import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { cpus, homedir, loadavg } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { estimateTokenCount } from "tokenx";
import { parseObservationGroups } from "../../../src/upstream/observation-groups.ts";
import { parseObserverOutput } from "../../../src/upstream/observer-agent.ts";
import {
  LIVE_THRESHOLD,
  ORCHESTRATOR,
  ORCHESTRATOR_LANES,
  orchestratorLane,
  WORKER,
} from "./orchestrator.mjs";
import { phase4, seeds } from "./phase4.mjs";
import { laneModel, PHASE5, phase5, phase5Fixture, phase5Seed } from "./phase5.mjs";
import { PHASE6, phase6, phase6Seed } from "./phase6.mjs";
import { REFLECTION_LANES, reflectionLane, reflectionSeed } from "./reflection.mjs";
import { STATE_LANES, stateLane } from "./state.mjs";

const PRIMARY = { providerID: "openai", id: "gpt-6.1-sol" };
const TERRA = "openai/gpt-6.1-terra#medium";
const BROKEN = "omfail/broken";
const MAX_CONCURRENT_LANES = 4;
const ALL_LANES = [
  "L1",
  "L2",
  "L3",
  "L4",
  "L5",
  "L5b",
  "L5c",
  "L6",
  "L7",
  "L7b",
  "L8",
  "L8b",
  "L9",
  ...PHASE5,
  ...PHASE6,
  ...REFLECTION_LANES,
  ...STATE_LANES,
  ...ORCHESTRATOR_LANES,
];
const { values } = parseArgs({
  options: {
    lanes: { type: "string", default: ALL_LANES.join(",") },
    "seed-dir": { type: "string" },
  },
});
const lanes = [...new Set(values.lanes.split(","))];
assert.ok(lanes.length && lanes.every((lane) => ALL_LANES.includes(lane)));
const hostLoad = () => ({ oneMinute: loadavg()[0], cpuCount: cpus().length });
const hostAtStart = hostLoad();
const version = execFileSync("opencode", ["--version"], { encoding: "utf8" }).trim();
assert.equal(version, "opencode v2.4.3");
const base = path.join(homedir(), ".local/state/opencode-om");
const root = path.join(base, "phase6");
mkdirSync(root, { recursive: true });
const out = mkdtempSync(path.join(root, "run-"));
console.log(`Evidence: ${out}`);

function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function readTrace(file) {
  if (!existsSync(file)) return [];
  const contents = readFileSync(file, "utf8");
  return contents
    .split("\n")
    .slice(0, -1)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function seedInputs(dir) {
  const sources = readdirSync(dir)
    .filter((name) => name.endsWith(".res.json"))
    .sort();
  const original = [
    ...new Set(
      sources.flatMap((name) => {
        const raw = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
        if (!raw.ok || typeof raw.text !== "string") return [];
        const parsed = parseObserverOutput(raw.text);
        return parsed.degenerate || !parsed.observations.trim() ? [] : [parsed.observations];
      }),
    ),
  ];
  assert.ok(original.length, "No usable real observation in the seed corpus");
  const input = [];
  let tokens = 0;
  for (let i = 0; tokens < 40_000; i++) {
    const date = new Date(Date.UTC(2026, 0, i + 1)).toLocaleDateString("en-US", {
      timeZone: "UTC",
      month: "short",
      day: "numeric",
      year: "numeric",
    });
    const text = original[i % original.length].replace(/^Date: .+$/gm, `Date: ${date}`);
    input.push(text);
    tokens += estimateTokenCount(text);
  }
  assert.ok(tokens >= 40_000 && tokens < 44_000, `Seed needs [40000, 44000) tokens; got ${tokens}`);
  return { input, tokens, originalCount: original.length };
}

async function stub(dir) {
  const file = path.join(dir, "stub.jsonl");
  const server = createServer((req, res) => {
    req.resume();
    req.once("end", () => {
      appendFileSync(
        file,
        `${JSON.stringify({ method: req.method, path: req.url, status: 500, at: Date.now() })}\n`,
      );
      res.writeHead(500, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ error: { message: "Forced OM fixture failure", type: "server_error" } }),
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    baseURL: `http://127.0.0.1:${server.address().port}/v1`,
    requests: () => readTrace(file),
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

async function startServer({ dir, project, config, traceFile, seedFile, lane, failing }) {
  const password = randomBytes(24).toString("base64url");
  const log = createWriteStream(path.join(dir, "server.log"), { mode: 0o600, flags: "a" });
  const child = spawn(
    "opencode",
    ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs", "--log-level", "info"],
    {
      cwd: project,
      env: {
        PATH: process.env.PATH,
        HOME: homedir(),
        USER: process.env.USER,
        LOGNAME: process.env.LOGNAME,
        XDG_DATA_HOME: process.env.XDG_DATA_HOME,
        XDG_CONFIG_HOME: path.join(dir, "xdg-config"),
        XDG_CACHE_HOME: path.join(dir, "cache"),
        XDG_STATE_HOME: path.join(dir, "state"),
        OPENCODE_CONFIG_DIR: config,
        OPENCODE_DB: process.env.OPENCODE_DB,
        OPENCODE_CONFIG_PROJECT_DISABLE: "1",
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
        OPENCODE_DISABLE_FILEWATCHER: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_SERVER_PASSWORD: password,
        OPENCODE_OM_TRACE: traceFile,
        OPENCODE_OM_LIVE_SEED: seedFile,
        OPENCODE_OM_LIVE_LANE: lane,
        OM_FIXTURE_KEY: failing ? "local-test-key" : undefined,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const closed = once(child, "close");
  const ready = Promise.withResolvers();
  let startup = "";
  const capture = (chunk) => {
    log.write(chunk);
    if (startup === undefined) return;
    startup += chunk;
    const url = startup.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (url) {
      startup = undefined;
      ready.resolve(url);
    }
  };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  async function stop() {
    child.kill("SIGTERM");
    const ended = await Promise.race([
      closed.then(() => true),
      delay(15_000, false, { ref: false }),
    ]);
    if (!ended) {
      child.kill("SIGKILL");
      await closed;
    }
    log.end();
    await once(log, "finish");
    return ended;
  }
  try {
    const url = await Promise.race([
      ready.promise,
      closed.then(([code]) => {
        throw new Error(`Server exited before readiness (${code})`);
      }),
      delay(30_000, undefined, { ref: false }).then(() => {
        throw new Error("Server startup timed out");
      }),
    ]);
    const request = (route, options) =>
      fetch(`${url}${route}`, {
        ...options,
        headers: { authorization, "content-type": "application/json" },
      });
    const api = async (method, route, body) => {
      const response = await request(route, {
        method,
        signal: AbortSignal.timeout(240_000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      assert.ok(
        response.ok,
        `${method} ${route}: ${response.status} ${await response.clone().text()}`,
      );
      if (response.status === 204) return;
      const value = await response.json();
      return value.data ?? value;
    };
    return { api, request, stop, url, password };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function run(lane) {
  const dir = path.join(out, lane);
  const project = path.join(dir, "project");
  const config = path.join(dir, "config");
  const traceFile = path.join(dir, "trace.jsonl");
  mkdirSync(project, { recursive: true, mode: 0o700 });
  mkdirSync(config, { mode: 0o700 });
  writeFileSync(traceFile, "", { mode: 0o600 });
  const phaseFive = PHASE5.includes(lane);
  const reflection = REFLECTION_LANES.includes(lane);
  const state = STATE_LANES.includes(lane);
  const orchestrator = ORCHESTRATOR_LANES.includes(lane);
  const model = lane.endsWith("-claude")
    ? { providerID: "claude-agent", id: "haiku" }
    : laneModel(lane, PRIMARY);
  const observerCorpus = () =>
    seedInputs(values["seed-dir"] ?? path.join(base, "spikes/s5/run1/jobs")).input;
  const steps =
    lane === "L2"
      ? [{ groups: observerCorpus(), synthetic: true }]
      : reflection
        ? reflectionSeed(lane, observerCorpus())
        : phaseFive
          ? phase5Seed(lane)
          : PHASE6.includes(lane)
            ? phase6Seed(lane)
            : seeds(lane);
  const seedFile = steps.length ? path.join(dir, "seed.json") : undefined;
  if (seedFile) writeJson(seedFile, steps);
  const failing = lane === "L3" || PHASE6.includes(lane) ? await stub(dir) : undefined;
  const compactionFixture = phaseFive ? await phase5Fixture(lane, dir, readTrace) : undefined;
  writeJson(path.join(config, "opencode.json"), {
    model: `${model.providerID}/${model.id}`,
    snapshots: false,
    compaction: compactionFixture?.compaction ?? { auto: false, background: false },
    warming: compactionFixture?.warming ?? false,
    experimental: {
      full_codemode: false,
      ...(lane === "L8b" && { sqlite_fts: true }),
      ...(state && { todo: true }),
    },
    tool_output: orchestrator
      ? { max_bytes: 400_000, max_lines: 2_500 }
      : { max_bytes: 80_000, max_lines: 1_000 },
    ...(orchestrator && {
      agents: {
        [ORCHESTRATOR]: {
          mode: "primary",
          system:
            "You run a scripted test. Follow the latest request exactly. Treat completed tool calls in the conversation as finished. A background-result only needs the requested acknowledgment.",
        },
        [WORKER]: {
          mode: "subagent",
          model: `${PRIMARY.providerID}/${PRIMARY.id}`,
          description: "An OpenAI worker for the orchestrator live fixture.",
          system:
            "Follow the parent prompt. Run only the specified fixture call, then return the requested short text.",
        },
      },
    }),
    permissions: [
      { action: "om_fixture", resource: "*", effect: "allow" },
      { action: "om_recall", resource: "*", effect: "allow" },
      { action: "subagent", resource: "*", effect: "allow" },
      ...(state ? [{ action: "todowrite", resource: "*", effect: "allow" }] : []),
    ],
    plugins: [
      {
        package: import.meta.dirname,
        ...(failing && { options: { model: BROKEN } }),
        ...(compactionFixture?.options && { options: compactionFixture.options }),
        ...(orchestrator && {
          options: {
            activationByAgent: {
              [ORCHESTRATOR]: { pendingTokens: LIVE_THRESHOLD, atWakeOnly: true },
            },
          },
        }),
      },
    ],
    ...(compactionFixture?.providers && { providers: compactionFixture.providers }),
    ...(failing && {
      providers: {
        omfail: {
          name: "OM deliberate failure",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: failing.baseURL },
          env: ["OM_FIXTURE_KEY"],
          models: {
            broken: {
              name: "Broken",
              capabilities: { input: ["text"], output: ["text"] },
              limit: { context: 128_000, output: 16_000 },
            },
          },
        },
      },
    }),
  });
  const start = (lane) =>
    startServer({
      dir,
      project,
      config,
      traceFile,
      seedFile,
      lane,
      failing: failing ?? compactionFixture?.providers,
    });
  let host;
  const api = (...args) => host.api(...args);
  const owned = new Set();
  const archive = (id) => api("PATCH", `/api/session/${id}`, { archived: true });
  const own = async ({ id }) => {
    owned.add(id);
    await archive(id);
    return id;
  };
  const create = () =>
    api("POST", "/api/session", {
      title: `Observational Memory live ${lane}`,
      agent: orchestrator ? ORCHESTRATOR : "build",
      model,
      location: { directory: project },
    }).then(own);
  try {
    host = await start(lane);
    const sessionID = await create();
    const send = async (id, text, expected = model) => {
      const admission = await api("POST", `/api/session/${id}/prompt`, { text });
      await archive(id);
      await api("POST", `/api/experimental/session/${id}/wait`);
      const settled = await api("GET", `/api/session/${id}`);
      const plugins = await api(
        "GET",
        `/api/plugin?location[directory]=${encodeURIComponent(project)}`,
      );
      const plugin = plugins.find(
        ({ id, source }) => id === "om.live.real" || source.path === import.meta.dirname,
      );
      writeJson(path.join(dir, "plugin.json"), plugin ?? null);
      assert.equal(plugin?.state.status, "active", JSON.stringify(plugin?.state));
      assert.equal(settled.outcome, "succeeded", `Primary ${lane} ${settled.outcome}`);
      assert.equal(settled.model?.providerID, expected.providerID);
      assert.equal(settled.model?.id, expected.id);
      assert.ok(settled.time.archived, `Session ${lane} was not archived`);
      return admission;
    };
    const prompt = (text) => send(sessionID, text);
    const traces = () => readTrace(traceFile);
    async function until(pred, label, timeout = 180_000) {
      const deadline = Date.now() + timeout;
      do {
        const entries = traces();
        const value = entries.find(pred);
        if (value) return value;
        const failure = entries.find(({ event }) => event === "model-error");
        if (failure) throw new Error(`${label}: ${JSON.stringify(failure)}`);
        await delay(250);
      } while (Date.now() < deadline);
      throw new Error(`${label} did not appear in the trace`);
    }
    const recordOf = (kind) => (entry) => entry.event === "record" && entry.record.kind === kind;
    const realCall =
      (kind) =>
      ({ event, ok, model, kind: use }) =>
        event === "generate" && ok && model === TERRA && use === kind;
    let result;
    if (orchestrator) {
      result = await orchestratorLane({ api, project, sessionID, traces, until, archive, model });
    } else if (state) {
      result = await stateLane({
        api,
        own,
        sessionID,
        traces,
        until,
        model,
        project,
        childModel: PRIMARY,
      });
    } else if (lane === "L2") {
      await prompt("Reply with READY. No tools.");
      const generated = await until(realCall("reflect"), "real reflector response");
      await prompt("Reply with DONE. No tools.");
      const { call, record } = await until(recordOf("reflection"), "reflection publication");
      const seeded = traces().find(({ event }) => event === "seed");
      const folded = record.foldedChunkIds.map((id) =>
        seeded.groups.find((group) => group.id === id),
      );
      assert.ok(folded.length && folded.every(Boolean));
      const ranges = parseObservationGroups(record.observations).map(({ range }) => range);
      assert.ok(ranges.length, "Reflection must retain recall provenance");
      for (const group of folded) {
        const [first, last] = group.range.split(":");
        assert.ok(
          ranges.some((range) =>
            range.split(",").some((span) => {
              const [start, end] = span.split(":");
              return start <= first && last <= end;
            }),
          ),
          `Lost seed range ${group.range}`,
        );
      }
      const prefixes = new Set(
        traces()
          .filter(({ event }) => event === "hook")
          .map(({ prefix }) => prefix),
      );
      assert.equal(prefixes.size, 2, "Expected one projected prefix change after reflection");
      assert.equal(record.model, generated.model);
      assert.ok(record.level >= 1 && record.level <= 4);
      result = {
        reflector: generated,
        recordTokens: record.observationTokens,
        level: record.level,
        seededTokens: seeded.tokens,
        foldedGroups: folded.length,
        ranges,
        publicationCall: call,
        prefixChanges: 1,
      };
    } else if (lane === "L1") {
      await prompt(
        "Use om_fixture six times with bulk=true, once for each batch 1 through 6 in order. Make exactly one call at a time and wait for its result before asking for the next batch. Then list the six facts and finish.",
      );
      const toolRuns = traces().filter(({ event, bulk }) => event === "fixture" && bulk);
      assert.deepEqual(
        toolRuns.map(({ batch }) => batch),
        [1, 2, 3, 4, 5, 6],
      );
      const generated = await until(realCall("observe"), "real observer response");
      const chunk = await until(recordOf("chunk"), "chunk commit");
      if (!traces().some(recordOf("activation")))
        await prompt("List those six facts again. No tools.");
      const activation = await until(recordOf("activation"), "activation commit");
      const chunks = traces().filter(recordOf("chunk"));
      assert.equal(chunk.record.model, TERRA);
      assert.ok(
        activation.record.chunkIds.some((id) =>
          chunks.some(({ record }) => record.id === id && record.model === TERRA),
        ),
      );
      result = {
        observer: generated,
        chunks: chunks.length,
        activationCall: activation.call,
        fixtureTokens: toolRuns.map(({ tokens }) => tokens),
      };
    } else if (lane === "L3") {
      await prompt(
        "Call om_fixture with bulk=true and batch=1 exactly once. Then repeat the fact and finish.",
      );
      const generated = await until(realCall("observe"), "fallback observer response");
      const trace = await until(({ event }) => event === "failover", "failover trace");
      const { record } = await until(recordOf("chunk"), "fallback chunk commit");
      const requests = failing.requests();
      assert.equal(requests.length, 3, "HTTP 500 must reach the stub once per OM attempt");
      assert.ok(
        requests.every(({ method, path }) => method === "POST" && path === "/v1/chat/completions"),
      );
      assert.equal(trace.servedBy, TERRA);
      assert.equal(record.model, TERRA);
      const attempts = trace.attempts.filter(({ model }) => model === BROKEN);
      assert.equal(attempts.length, 3);
      assert.ok(attempts.every(({ status, kind }) => status === 500 && kind === "transient"));
      result = {
        observer: generated,
        servedBy: trace.servedBy,
        stubRequests: requests.length,
        attempts,
      };
    } else if (reflection) {
      result = await reflectionLane(lane, {
        api,
        project,
        sessionID,
        prompt,
        traces,
        until,
        steps,
        terra: TERRA,
      });
    } else if (PHASE6.includes(lane)) {
      result = await phase6(lane, {
        host,
        api,
        own,
        project,
        config,
        sessionID,
        prompt,
        traces,
        dir,
        model,
        terra: TERRA,
      });
    } else if (compactionFixture) {
      result = await phase5(lane, {
        api,
        send,
        sessionID,
        traces,
        until,
        fixture: compactionFixture,
        dir,
        archive,
        save: (name, value) => writeJson(path.join(dir, `${name}.json`), value),
      });
    } else {
      result = await phase4(lane, {
        api,
        create,
        own,
        send,
        sessionID,
        traces,
        until,
        async restart(mode = lane) {
          assert.equal(await host.stop(), true, "Server did not exit after SIGTERM");
          host = undefined;
          host = await start(mode);
        },
      });
    }
    const entries = traces();
    const hooks = entries.filter(({ event }) => event === "hook");
    const phase3 = lane === "L1" || lane === "L2" || lane === "L3";
    const tokens = hooks.map(({ pendingTokens, activeTokens }) => [pendingTokens, activeTokens]);
    assert.ok(
      tokens.length &&
        tokens.every(
          ([pending, active]) =>
            pending <
              (orchestrator
                ? 120_000
                : phase3 || phaseFive || PHASE6.includes(lane) || reflection || state
                  ? 60_000
                  : 6_000) && active < (phase3 || reflection ? 44_000 : 20_000),
        ),
      `A non-blocking fixture crossed a threshold: ${JSON.stringify(tokens)}`,
    );
    const maxNonBlockingHookMs = Math.max(
      ...entries
        .filter(({ event }) => event === "hook" || event === "generate-hook")
        .map(({ hookMs }) => hookMs),
    );
    assert.ok(maxNonBlockingHookMs < 50, `Non-block hook exceeded 50ms: ${maxNonBlockingHookMs}`);
    assert.ok(!entries.some(({ event }) => event === "model-error"));
    const cursorScans = hooks.reduce((total, { cursorScans }) => total + cursorScans, 0);
    assert.ok(cursorScans > 0, "No hook performed a freshness scan");
    const scanTimes = hooks
      .filter(({ cursorScans }) => cursorScans > 0)
      .map(({ cursorScanMs }) => cursorScanMs)
      .sort((a, b) => a - b);
    return {
      lane,
      ...result,
      hooks: hooks.length,
      maxNonBlockingHookMs,
      maxFirstHookMs: Math.max(
        ...hooks.filter(({ call }) => call === 1).map(({ hookMs }) => hookMs),
      ),
      cursorScans,
      p95CursorScanHookMs: scanTimes[Math.ceil(scanTimes.length * 0.95) - 1],
      maxCursorScanHookMs: scanTimes.at(-1),
      coldModelErrors: entries.filter(
        ({ event, tag }) => event === "generate" && tag === "Generate.ModelNotFoundError",
      ).length,
    };
  } finally {
    try {
      if (host) for (const id of owned) await archive(id);
    } finally {
      await host?.stop();
      await failing?.close();
      await compactionFixture?.close();
    }
  }
}

const outcomes = new Array(lanes.length);
let failedPhase5 = false;
async function runBatch(batch) {
  const pending = batch.values();
  await Promise.all(
    Array.from({ length: Math.min(MAX_CONCURRENT_LANES, batch.length) }, async () => {
      for (const [i, lane] of pending) {
        if (failedPhase5) {
          outcomes[i] = {
            ok: false,
            lane,
            error: "Not started after a required Phase 5 lane failed",
          };
          continue;
        }
        try {
          outcomes[i] = { ok: true, ...(lane === "L14" && { probe: true }), ...(await run(lane)) };
        } catch (error) {
          outcomes[i] = {
            ok: false,
            lane,
            ...(lane === "L14" && { probe: true }),
            error: String(error),
          };
          if (PHASE5.includes(lane) && lane !== "L14") failedPhase5 = true;
        }
      }
    }),
  );
}
const indexedLanes = [...lanes.entries()];
let start = 0;
for (const [i, lane] of indexedLanes) {
  if (lane !== "L15" && !STATE_LANES.includes(lane) && !ORCHESTRATOR_LANES.includes(lane)) continue;
  // Another host on the shared data directory can pause an active goal (F62).
  await runBatch(indexedLanes.slice(start, i));
  await runBatch([[i, lane]]);
  start = i + 1;
}
await runBatch(indexedLanes.slice(start));
const hostAtEnd = hostLoad();
for (const outcome of outcomes) {
  const dir = path.join(out, outcome.lane);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeJson(path.join(dir, "summary.json"), { version, ...outcome });
}
const summary = {
  version,
  head: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  load: { start: hostAtStart, end: hostAtEnd },
  outcomes,
};
writeJson(path.join(out, "summary.json"), summary);
console.log(JSON.stringify(summary, null, 2));
process.exitCode = outcomes.every(({ ok, probe }) => ok || probe) ? 0 : 1;
