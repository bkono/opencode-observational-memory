import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getEncoding } from "js-tiktoken";
import { passwordFor, startServer } from "../lib/oc.mjs";
import { bulk, tool } from "./plugin/fixture.ts";

const model = { providerID: "simulation", id: "gpt-sim-model" };
const port = 47333;
const root = path.join(homedir(), ".local/state/opencode-om/spikes/s6");
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(path.join(root, "run-"));
const hookFile = path.join(dir, "hooks.jsonl");
const database = path.join(dir, "opencode.sqlite");
const tokensPerResult = getEncoding("o200k_base").encode(bulk).length;
assert.equal(tokensPerResult, 10_000);
console.log(`Evidence: ${dir}`);
assert.match(execFileSync("opencode", ["--version"], { encoding: "utf8" }), /\bv2\.4\.3\b/);

const drive = path.join(dir, "drive");
mkdirSync(drive);
writeFileSync(
  path.join(drive, "s6.json"),
  JSON.stringify({
    endpoints: { ui: "ws://127.0.0.1:0", backend: "ws://127.0.0.1:0" },
  }),
);
const config = {
  model: `${model.providerID}/${model.id}`,
  snapshots: false,
  compaction: { auto: false, background: false },
  experimental: { full_codemode: false },
  permissions: [{ action: "*", resource: "*", effect: "allow" }],
  providers: {
    simulation: {
      name: "Simulation",
      package: "aisdk:@ai-sdk/openai-compatible",
      settings: { baseURL: "https://api.openai.com/v1" },
      request: { body: { apiKey: "sim-key" } },
      models: {
        [model.id]: {
          name: "Simulated Model",
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          limit: { context: 128_000, output: 16_000 },
        },
      },
    },
  },
};
Object.assign(process.env, {
  XDG_CONFIG_HOME: path.join(dir, "xdg-config"),
  XDG_DATA_HOME: path.join(dir, "data"),
  XDG_CACHE_HOME: path.join(dir, "cache"),
  XDG_STATE_HOME: path.join(dir, "state"),
  OPENCODE_CONFIG: "",
  OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  OPENCODE_CONFIG_PROJECT_DISABLE: "1",
  OPENCODE_DB: database,
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_FILEWATCHER: "1",
  OPENCODE_SIMULATE: "1",
  OPENCODE_DRIVE: "s6",
  OPENCODE_TEST_HOME: dir,
  DRIVE_REGISTRY_DIR: drive,
});

const server = await startServer({
  dir,
  port,
  plugins: [path.resolve(import.meta.dirname, "plugin")],
  env: { OM_S6_HOOKS: hookFile },
});
const headers = {
  authorization: `Basic ${Buffer.from(`opencode:${passwordFor(server.url)}`).toString("base64")}`,
  "content-type": "application/json",
};
const api = async (method, route, body) => {
  const response = await fetch(server.url + route, {
    method,
    headers,
    signal: AbortSignal.timeout(60_000),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok)
    throw new Error(`${method} ${route}: ${response.status} ${await response.text()}`);
  return response.status === 204 ? undefined : (await response.json()).data;
};

const failures = [];
const invocations = [];
const replies = new Map();
let seq = 0;
let call = 0;
let turn;
let socket;
function rpc(method, params) {
  const id = ++seq;
  const promise = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      replies.delete(id);
      reject(new Error(`${method} timed out`));
    }, 5_000);
    replies.set(id, ({ result, error }) => {
      clearTimeout(timeout);
      if (error) reject(new Error(`${method}: ${JSON.stringify(error)}`));
      else resolve(result);
    });
  });
  socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  return promise;
}

async function answer({ id, body }) {
  assert.ok(turn && !turn.finished, "Unexpected provider invocation");
  assert.equal(body.model, model.id);
  const offered = body.tools?.map((candidate) => candidate.function?.name);
  assert.ok(offered?.includes(tool), `Fixture tool missing from ${JSON.stringify(offered)}`);
  const toolCall = turn.remaining-- > 0;
  const finish = toolCall ? "tool-calls" : "stop";
  const messages = body.messages ?? [];
  const inputChars = JSON.stringify(messages).length;
  assert.ok(inputChars < 32_000, `Projected messages are too large: ${inputChars} chars`);
  assert.ok(!JSON.stringify(body).includes(" data data data data data"));
  const row = {
    sessionID: turn.sessionID,
    id,
    toolCall,
    finish,
    inputChars,
    inputRoles: messages.map((message) => message.role),
  };
  invocations.push(row);
  appendFileSync(path.join(dir, "provider.jsonl"), `${JSON.stringify(row)}\n`);
  const items = toolCall
    ? [
        {
          type: "toolCall",
          index: 0,
          id: `call_history_${++call}`,
          name: tool,
          input: { bulk: turn.bulk },
        },
      ]
    : [{ type: "textDelta", text: "OK" }];
  if (!toolCall) turn.finished = true;
  await rpc("llm.chunk", { id, items });
  await rpc("llm.finish", { id, reason: finish });
}

async function runTurn(sessionID, count, isBulk) {
  const started = performance.now();
  const initialInvocations = invocations.length;
  const failure = Promise.withResolvers();
  turn = { sessionID, remaining: count, bulk: isBulk, finished: false, reject: failure.reject };
  await Promise.race([
    (async () => {
      await api("POST", `/api/session/${sessionID}/prompt`, { text: "Run the fixture." });
      await api("POST", `/api/experimental/session/${sessionID}/wait`);
    })(),
    failure.promise,
  ]);
  assert.deepEqual(failures, []);
  assert.ok(turn.finished, `Session ${sessionID} did not finish fixture turn`);
  assert.equal(invocations.length - initialInvocations, count + 1);
  const info = await api("GET", `/api/session/${sessionID}`);
  assert.equal(info.outcome, "succeeded");
  turn = undefined;
  return performance.now() - started;
}

const targets = [20, 100, 200];
const rounds = 7;
const fixtures = [];
try {
  const log = readFileSync(path.join(dir, "server.log"), "utf8");
  const endpoint = log.match(/opencode drive backend websocket: (ws:\/\/127\.0\.0\.1:\d+)/)?.[1];
  assert.ok(endpoint, "Simulation backend did not start");
  assert.ok(!["47320", "47321", "47330"].includes(new URL(endpoint).port));
  socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id !== undefined && message.id !== null) {
      replies.get(message.id)?.(message);
      replies.delete(message.id);
    } else if (message.method === "llm.request") {
      answer(message.params).catch((error) => {
        failures.push(String(error));
        appendFileSync(path.join(dir, "errors.log"), `${error.stack}\n`);
        turn?.reject(error);
      });
    }
  };
  await rpc("simulation.handshake", {
    client: { name: "om-s6", version: "1" },
    expectedRole: "backend",
    offeredVersions: [1],
    requiredCapabilities: ["llm.attach", "llm.chunk", "llm.finish"],
    optionalCapabilities: [],
  });
  await rpc("llm.attach");

  for (const chunks of targets) {
    const { id } = await api("POST", "/api/session", {
      title: `S6 ${chunks}`,
      model,
      location: { directory: dir },
    });
    for (let written = 0; written < chunks; written += 20) {
      await runTurn(id, Math.min(20, chunks - written), true);
    }
    fixtures.push({ chunks, id, turns: [] });
  }
  for (let round = -1; round < rounds; round++) {
    const offset = (round + 1) % fixtures.length;
    for (const fixture of [...fixtures.slice(offset), ...fixtures.slice(0, offset)]) {
      fixture.turns.push({ round, ms: await runTurn(fixture.id, 1, false) });
    }
  }
} finally {
  socket?.close();
  const exited = once(server.child, "exit");
  server.stop();
  await exited;
}

const records = readFileSync(hookFile, "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
assert.equal(records.length, targets.length * (rounds + 1));
const db = new DatabaseSync(database, { readOnly: true });
const storedResults = db.prepare(`
  SELECT length(CAST(json_extract(data, '$.state.content[0].text') AS BLOB)) AS bytes
  FROM session_part
  WHERE session_id = ? AND type = 'tool' AND json_extract(data, '$.state.status') = 'completed'
  ORDER BY bytes
`);
const compacted = db.prepare(
  "SELECT count(*) AS count FROM session_message WHERE session_id = ? AND type = 'compaction'",
);
function summary(values) {
  const ordered = values.toSorted((a, b) => a - b);
  const at = (p) => ordered[Math.ceil(ordered.length * p) - 1];
  return { n: ordered.length, min: ordered[0], p50: at(0.5), p95: at(0.95), max: ordered.at(-1) };
}

const curve = fixtures.map(({ id, chunks, turns }) => {
  const persisted = storedResults.all(id).map(({ bytes }) => bytes);
  assert.deepEqual(persisted, [...Array(rounds + 1).fill(5), ...Array(chunks).fill(bulk.length)]);
  assert.equal(compacted.get(id).count, 0);
  const samples = records.filter((row) => row.sessionID === id);
  assert.equal(samples.length, rounds + 1);
  assert.ok(
    samples.every(
      (row) =>
        row.bulkResults === chunks &&
        row.projectedMessages === 2 &&
        row.apiMessages >= chunks &&
        row.gapMs > 0 &&
        row.apiMs > 0,
    ),
  );
  const measured = samples.slice(1);
  return {
    sessionID: id,
    storedToolTextTokens: chunks * tokensPerResult,
    storedToolTextBytes: chunks * bulk.length,
    bulkResults: chunks,
    compactedRows: 0,
    gapMs: summary(measured.map((row) => row.gapMs)),
    contextMs: summary(measured.map((row) => row.apiMs)),
    rawMessages: measured.map((row) => row.rawMessages),
    ctxMessages: measured.map((row) => row.apiMessages),
    measuredTurnMs: summary(turns.slice(1).map((row) => row.ms)),
  };
});
db.close();
const result = {
  port,
  model,
  tokenizer: "o200k_base",
  tokensPerResult,
  synthetic: true,
  failures,
  providerCalls: invocations.length,
  maxProviderMessagesChars: Math.max(...invocations.map((row) => row.inputChars)),
  curve,
};
writeFileSync(path.join(dir, "results.json"), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
