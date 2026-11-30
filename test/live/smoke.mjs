import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const version = execFileSync("opencode", ["--version"], { encoding: "utf8" }).trim();
assert.equal(version, "opencode v2.4.3");
const repo = path.resolve(import.meta.dirname, "../..");
const root = path.join(homedir(), ".local/state/opencode-om/phase2");
mkdirSync(root, { recursive: true });
const evidence = mkdtempSync(path.join(root, "run-"));
const project = path.join(evidence, "project");
const tmp = path.join(evidence, "tmp");
mkdirSync(project);
mkdirSync(tmp);
console.log(`Evidence: ${evidence}`);

const model = { providerID: "simulation", id: "gpt-sim-model" };
const sessions = [
  { id: "ses_phase2_primary", agent: "build", prompt: "Primary smoke prompt." },
  {
    id: "ses_phase2_child",
    parentID: "ses_phase2_primary",
    agent: "explore",
    prompt: "Subagent smoke prompt.",
  },
];
const requests = [
  ...sessions,
  {
    id: sessions[0].id,
    prompt: `<background-result kind="subagent" sessionID="${sessions[1].id}"`,
  },
];
const config = {
  plugins: [repo, path.join(import.meta.dirname, "capture")],
  model: `${model.providerID}/${model.id}`,
  snapshots: false,
  compaction: { auto: false, background: false },
  experimental: { full_codemode: false },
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

async function bounded(promise, label, ms = 30_000) {
  const stop = AbortSignal.timeout(ms);
  const timeout = new Promise((_, reject) =>
    stop.addEventListener("abort", () => reject(new Error(`${label} timed out`)), { once: true }),
  );
  return Promise.race([promise, timeout]);
}

function driver(socket, captures, failure, complete) {
  let seq = 0;
  const replies = new Map();
  const rpc = async (method, params) => {
    const id = ++seq;
    const reply = Promise.withResolvers();
    replies.set(id, reply);
    try {
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return await bounded(reply.promise, method, 5_000);
    } finally {
      replies.delete(id);
    }
  };
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (message.id != null) {
      const reply = replies.get(message.id);
      if (message.error) reply?.reject(new Error(JSON.stringify(message.error)));
      else reply?.resolve(message.result);
    } else if (message.method === "llm.request") {
      const { id, body } = message.params;
      captures.push(body);
      void (async () => {
        await rpc("llm.chunk", { id, items: [{ type: "textDelta", text: "OK" }] });
        await rpc("llm.finish", { id, reason: "stop" });
        if (captures.length === requests.length) complete.resolve();
      })().catch(failure.reject);
    }
  });
  return rpc;
}

const readJsonl = (file) =>
  existsSync(file)
    ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse)
    : [];

async function run(mode) {
  const dir = path.join(evidence, mode);
  const configDir = path.join(dir, "config");
  const drive = path.join(dir, "drive");
  const traceFile = path.join(dir, "om-trace.jsonl");
  const wireFile = path.join(dir, "wire.jsonl");
  const password = randomBytes(24).toString("base64url");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(drive);
  writeFileSync(path.join(configDir, "opencode.json"), JSON.stringify(config));
  writeFileSync(
    path.join(drive, "phase2.json"),
    JSON.stringify({ endpoints: { ui: "ws://127.0.0.1:0", backend: "ws://127.0.0.1:0" } }),
  );

  const child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: project,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      TMPDIR: tmp,
      TZ: "UTC",
      XDG_CONFIG_HOME: path.join(dir, "xdg-config"),
      XDG_DATA_HOME: path.join(dir, "data"),
      XDG_CACHE_HOME: path.join(dir, "cache"),
      XDG_STATE_HOME: path.join(dir, "state"),
      OPENCODE_CONFIG_DIR: configDir,
      OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      OPENCODE_DB: path.join(dir, "opencode.sqlite"),
      OPENCODE_TEST_HOME: dir,
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_FILEWATCHER: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_SIMULATE: "1",
      OPENCODE_DRIVE: "phase2",
      DRIVE_REGISTRY_DIR: drive,
      OPENCODE_OM_DISABLE: mode === "disabled" ? "1" : "0",
      OPENCODE_OM_TRACE: traceFile,
      OPENCODE_OM_SMOKE_CAPTURE: wireFile,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const log = createWriteStream(path.join(dir, "server.log"));
  let output = "";
  const ready = Promise.withResolvers();
  const failure = Promise.withResolvers();
  const complete = Promise.withResolvers();
  let socket;
  const closed = once(child, "close");
  const aborted = closed.then(([code, signal]) => {
    throw new Error(`opencode exited (${code ?? signal}); see ${dir}/server.log`);
  });
  aborted.catch(() => {});
  failure.promise.catch(() => {});
  const receive = (chunk) => {
    log.write(chunk);
    output += chunk;
    const url = output.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    const backend = output.match(
      /opencode drive backend websocket: (ws:\/\/127\.0\.0\.1:\d+)/,
    )?.[1];
    if (url && backend) ready.resolve({ url, backend });
  };
  child.stdout.on("data", receive);
  child.stderr.on("data", receive);
  const bodies = [];
  try {
    const { url, backend } = await bounded(
      Promise.race([ready.promise, aborted]),
      "server startup",
    );
    socket = new WebSocket(backend);
    await bounded(
      new Promise((resolve, reject) => {
        socket.addEventListener("open", resolve, { once: true });
        socket.addEventListener("error", reject, { once: true });
      }),
      "drive connection",
      5_000,
    );
    const rpc = driver(socket, bodies, failure, complete);
    await rpc("simulation.handshake", {
      client: { name: "om-phase2-smoke", version: "1" },
      expectedRole: "backend",
      offeredVersions: [1],
      requiredCapabilities: ["llm.attach", "llm.chunk", "llm.finish"],
      optionalCapabilities: [],
    });
    await rpc("llm.attach");

    const api = async (method, route, body) => {
      const response = await fetch(`${url}${route}`, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
          "content-type": "application/json",
        },
        signal: AbortSignal.timeout(20_000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      assert.ok(
        response.ok,
        `${method} ${route}: ${response.status} ${await response.clone().text()}`,
      );
      return response.status === 204 ? undefined : (await response.json()).data;
    };
    await api("GET", "/api/plugin");
    for (const { id, parentID, agent, prompt } of sessions) {
      const created = await api("POST", "/api/session", {
        id,
        agent,
        parentID,
        title: `OM smoke ${agent}`,
        model,
        location: parentID ? undefined : { directory: project },
      });
      assert.equal(created.id, id);
      assert.equal(created.parentID, parentID);
      await api("POST", `/api/session/${id}/prompt`, { text: prompt });
      await Promise.race([
        api("POST", `/api/experimental/session/${id}/wait`),
        failure.promise,
        aborted,
      ]);
      assert.equal((await api("GET", `/api/session/${id}`)).outcome, "succeeded");
    }
    await bounded(Promise.race([complete.promise, failure.promise, aborted]), "parent wake");
    await api("POST", `/api/experimental/session/${sessions[0].id}/wait`);
  } finally {
    socket?.close();
    child.kill("SIGTERM");
    try {
      await bounded(closed, "server shutdown", 5_000);
    } catch {
      child.kill("SIGKILL");
      await closed;
    } finally {
      log.end();
      await once(log, "finish");
    }
  }

  const wire = readJsonl(wireFile);
  const traces = readJsonl(traceFile);
  assert.deepEqual(
    wire.map(({ sessionID }) => sessionID),
    requests.map(({ id }) => id),
  );
  assert.equal(bodies.length, requests.length);
  for (const [i, { body }] of wire.entries()) {
    assert.ok(
      JSON.stringify(JSON.parse(body)) === JSON.stringify(bodies[i]),
      `wire/backend mismatch at call ${i + 1}`,
    );
    assert.ok(bodies[i].messages.at(-1).content.includes(requests[i].prompt));
    assert.ok(!body.includes("<observational-memory>"));
  }
  assert.doesNotMatch(output, /\[opencode-om\]/);
  if (mode === "enabled") {
    assert.deepEqual(traces, [
      { sessionID: sessions[0].id, lane: "primary" },
      { sessionID: sessions[1].id, lane: "child" },
      { sessionID: sessions[0].id, lane: "primary" },
    ]);
  } else assert.deepEqual(traces, []);
  writeFileSync(path.join(dir, "provider.json"), JSON.stringify(bodies, null, 2));
  return wire.map(({ body }) => body);
}

const enabled = await run("enabled");
const disabled = await run("disabled");
for (const [i, body] of enabled.entries()) {
  assert.ok(body === disabled[i], `Provider wire bytes differ at call ${i + 1}; see ${evidence}`);
}
const result = {
  version,
  head: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim(),
  requests: enabled.map((body, i) => ({
    sessionID: requests[i].id,
    bytes: Buffer.byteLength(body),
    sha256: createHash("sha256").update(body).digest("hex"),
    identicalWithDisabled: true,
  })),
};
writeFileSync(path.join(evidence, "results.json"), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
