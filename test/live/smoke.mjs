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
import { THRESHOLDS } from "../../src/engine/config.ts";
import { BULK_RESULTS, OBSERVATIONS, PROMPT, SHORT_RESULTS, TOOL } from "./scenario.ts";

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
const noMemorySessions = [
  { id: "ses_phase2_primary", agent: "build", prompt: "Primary smoke prompt." },
  {
    id: "ses_phase2_child",
    parentID: "ses_phase2_primary",
    agent: "explore",
    prompt: "Subagent smoke prompt.",
  },
];
const noMemoryRequests = [
  ...noMemorySessions,
  {
    id: noMemorySessions[0].id,
    prompt: `<background-result kind="subagent" sessionID="${noMemorySessions[1].id}"`,
  },
];
const toolSession = { ...noMemorySessions[0], prompt: PROMPT };
const toolRequests = [
  ...Array.from({ length: BULK_RESULTS + SHORT_RESULTS }, (_, i) => ({
    id: toolSession.id,
    bulk: i < BULK_RESULTS,
  })),
  { id: toolSession.id },
];
const config = {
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

function driver(socket, captures, requests, failure, complete) {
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
      const step = requests[captures.length];
      captures.push(body);
      void (async () => {
        assert.ok(step, "Unexpected provider request");
        const tool = "bulk" in step;
        const items = tool
          ? [
              {
                type: "toolCall",
                index: 0,
                id: `call_history_${captures.length}`,
                name: TOOL,
                input: { bulk: step.bulk },
              },
            ]
          : [{ type: "textDelta", text: "OK" }];
        if (tool) {
          assert.ok(body.tools.some(({ function: definition }) => definition.name === TOOL));
        }
        await rpc("llm.chunk", { id, items });
        await rpc("llm.finish", { id, reason: tool ? "tool-calls" : "stop" });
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

async function run(mode, plugin = repo) {
  const scripted = mode === "active" || mode === "hung";
  const sessions = scripted ? [toolSession] : noMemorySessions;
  const requests = scripted ? toolRequests : noMemoryRequests;
  const dir = path.join(evidence, mode);
  const configDir = path.join(dir, "config");
  const drive = path.join(dir, "drive");
  const traceFile = path.join(dir, "om-trace.jsonl");
  const wireFile = path.join(dir, "wire.jsonl");
  const password = randomBytes(24).toString("base64url");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(drive);
  writeFileSync(
    path.join(configDir, "opencode.json"),
    JSON.stringify({
      ...config,
      plugins: [
        scripted ? path.join(import.meta.dirname, "scripted") : plugin,
        path.join(import.meta.dirname, "capture"),
      ],
      ...(scripted && { permissions: [{ action: TOOL, resource: "*", effect: "allow" }] }),
    }),
  );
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
      OPENCODE_OM_SMOKE_LANE: mode,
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
    const rpc = driver(socket, bodies, requests, failure, complete);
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
      if (response.status === 204) return;
      const result = await response.json();
      return Object.hasOwn(result, "output") ? result.output : result.data;
    };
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
    await bounded(Promise.race([complete.promise, failure.promise, aborted]), "provider script");
    await api("POST", `/api/experimental/session/${sessions[0].id}/wait`);
    assert.equal((await api("GET", `/api/session/${sessions[0].id}`)).outcome, "succeeded");
    const plugins = await api(
      "GET",
      `/api/plugin?location[directory]=${encodeURIComponent(project)}`,
    );
    writeFileSync(path.join(dir, "plugins.json"), JSON.stringify(plugins, null, 2));
    for (const id of [
      scripted ? "om.phase2-smoke.scripted" : "solvedbydev.observational-memory",
      "om.phase2-smoke.capture",
    ]) {
      assert.equal(plugins.find((plugin) => plugin.id === id)?.state.status, "active", id);
    }
    if (mode === "disabled") {
      const status = await api(
        "POST",
        `/api/rpc/solvedbydev.observational-memory/status?${new URLSearchParams({ "location[directory]": project })}`,
        { input: { sessionID: sessions[0].id } },
      );
      assert.equal(status.paused.kind, "disabled");
      assert.equal(status.pendingTokens, null);
      writeFileSync(path.join(dir, "status.json"), JSON.stringify(status, null, 2));
    }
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
    if (!scripted) {
      assert.ok(bodies[i].messages.at(-1).content.includes(requests[i].prompt));
      assert.ok(!body.includes("<observational-memory>"));
    }
  }
  assert.doesNotMatch(output, /\[opencode-om\]/);
  if (mode === "enabled") {
    assert.deepEqual(
      traces.filter(({ lane }) => lane),
      [
        { sessionID: sessions[0].id, lane: "primary" },
        { sessionID: sessions[1].id, lane: "child" },
        { sessionID: sessions[0].id, lane: "primary" },
      ],
    );
    assert.deepEqual(
      traces.filter(({ event }) => event === "chain").map(({ available }) => available),
      [[]],
    );
  } else if (mode === "disabled") assert.deepEqual(traces, []);
  writeFileSync(path.join(dir, "provider.json"), JSON.stringify(bodies, null, 2));
  return { wire: wire.map(({ body }) => body), bodies, traces };
}

const parent = execFileSync("git", ["rev-parse", "origin/main"], {
  cwd: repo,
  encoding: "utf8",
}).trim();
const parentPlugin = path.join(evidence, "parent-plugin");
mkdirSync(parentPlugin);
execFileSync("tar", ["-xf", "-", "-C", parentPlugin], {
  input: execFileSync("git", ["archive", parent, "package.json", "pnpm-lock.yaml", "src"], {
    cwd: repo,
  }),
});
execFileSync("pnpm", ["install", "--frozen-lockfile", "--offline"], {
  cwd: parentPlugin,
  stdio: "inherit",
});

const enabled = (await run("enabled")).wire;
const disabled = (await run("disabled")).wire;
const baseline = (await run("parent", parentPlugin)).wire;
const recallTool = ({ function: definition }) => definition?.name === "om_recall";
const withoutRecall = enabled.map((body, i) => {
  const request = JSON.parse(body);
  const definitions = request.tools.filter(recallTool);
  const primary = noMemoryRequests[i].id === noMemorySessions[0].id;
  assert.equal(definitions.length, Number(primary), `Recall registration at call ${i + 1}`);
  if (!primary) return body;
  assert.equal(JSON.stringify(request), body, "The provider wire must round-trip as JSON");
  request.tools = request.tools.filter((tool) => !recallTool(tool));
  return JSON.stringify(request);
});
for (const [i, body] of withoutRecall.entries()) {
  assert.ok(
    body === disabled[i],
    `Enabled/disabled wire differs beyond recall registration at call ${i + 1}; see ${evidence}`,
  );
  assert.ok(enabled[i] === baseline[i], `Head/main wire differs at call ${i + 1}; see ${evidence}`);
}

const active = await run("active");
const hung = await run("hung");
for (const lane of [active, hung]) {
  assert.equal(lane.traces.length, toolRequests.length);
  for (const body of lane.bodies) {
    assert.ok(body.messages.some(({ role, content }) => role === "user" && content === PROMPT));
  }
}

const firstActivation = active.traces.findIndex(({ activationCount }) => activationCount > 0);
assert.ok(firstActivation > 0, "The active lane must buffer and then activate");
assert.ok(!active.wire[firstActivation - 1].includes("<observational-memory>"));
assert.ok(active.traces[firstActivation].observerCalls.every((mode) => mode === "buffer"));
assert.ok(active.traces[firstActivation].observerCalls.length > 0);
let extensions = 0;
let omittedCalls = 0;
let previousMessages;
for (let i = firstActivation; i < active.traces.length; i++) {
  const trace = active.traces[i];
  assert.equal(trace.memory.role, "user");
  assert.ok(!Object.hasOwn(trace.memory, "id"));
  assert.ok(Array.isArray(trace.memory.content));
  assert.ok(trace.memory.content.some(({ text }) => text.includes(OBSERVATIONS)));
  const { messages } = active.bodies[i];
  const memory = messages.find(
    ({ role, content }) =>
      role === "user" && JSON.stringify(content).includes("<observational-memory>"),
  );
  assert.ok(memory && !Object.hasOwn(memory, "id"));
  assert.equal(memory.content, trace.memory.content.map(({ text }) => text).join(""));
  assert.ok(trace.requestId && trace.projectedIds.includes(trace.requestId));
  const omitted = new Set(trace.observedIds.filter((id) => id !== trace.requestId));
  assert.ok(omitted.size > 0);
  assert.deepEqual(
    trace.projectedIds,
    trace.rawIds.filter((id) => !omitted.has(id)),
  );
  const removed = trace.ownedCalls.flatMap(([id, calls]) => (omitted.has(id) ? calls : []));
  assert.ok(removed.length > 0);
  for (const call of removed) {
    assert.ok(hung.wire[i].includes(call), `Missing unomitted control for ${call}`);
    assert.ok(!active.wire[i].includes(call), `Observed tool call ${call} leaked to provider`);
  }
  omittedCalls = Math.max(omittedCalls, removed.length);

  const serialized = JSON.stringify(messages);
  assert.ok(active.wire[i].includes(`"messages":${serialized}`));
  if (previousMessages && trace.activationCount === active.traces[i - 1].activationCount) {
    assert.ok(
      serialized.startsWith(`${previousMessages.slice(0, -1)},`),
      `Wire prefix changed at call ${i + 1}`,
    );
    extensions++;
  }
  previousMessages = serialized;
}
assert.ok(extensions >= SHORT_RESULTS, "Expected consecutive append-only provider requests");

const hungTimes = hung.traces.map(({ hookMs }) => hookMs);
assert.ok(
  hungTimes.every((ms) => ms >= 0 && ms < 50),
  `Hung hook timings: ${hungTimes}`,
);
assert.deepEqual(hung.traces.at(-1).observerCalls, ["buffer"]);
assert.ok(hung.traces.every(({ activationCount }) => activationCount === 0));
assert.ok(hung.wire.every((body) => !body.includes("<observational-memory>")));
const hungPendingTokens = Math.max(...hung.traces.map(({ pendingTokens }) => pendingTokens));
assert.ok(
  hungPendingTokens >= THRESHOLDS.messageTokens &&
    hungPendingTokens < THRESHOLDS.observationBlockAfter,
  `Hung lane pending tokens: ${hungPendingTokens}`,
);

const result = {
  version,
  head: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim(),
  parent,
  requests: enabled.map((body, i) => ({
    sessionID: noMemoryRequests[i].id,
    bytes: Buffer.byteLength(body),
    sha256: createHash("sha256").update(body).digest("hex"),
    recallToolAdded: body !== withoutRecall[i],
    otherwiseIdenticalWithDisabled: true,
    otherwiseIdenticalWithParent: true,
  })),
  active: {
    outcome: "succeeded",
    providerCalls: active.wire.length,
    firstActivationCall: firstActivation + 1,
    omittedCalls,
    extensions,
    contextMemoryContent: "array",
    wireMemoryContent: "OpenAI Chat joins text parts into a string",
  },
  hung: {
    outcome: "succeeded",
    providerCalls: hung.wire.length,
    maxPendingTokens: hungPendingTokens,
    hookMs: hungTimes,
  },
};
writeFileSync(path.join(evidence, "results.json"), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
