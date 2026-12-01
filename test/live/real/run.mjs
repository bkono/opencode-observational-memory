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
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { estimateTokenCount } from "tokenx";
import { parseObservationGroups } from "../../../src/upstream/observation-groups.ts";
import { parseObserverOutput } from "../../../src/upstream/observer-agent.ts";

const PRIMARY = { providerID: "openai", id: "gpt-6.1-sol" };
const TERRA = "openai/gpt-6.1-terra#medium";
const BROKEN = "omfail/broken";
const { values } = parseArgs({
  options: { lanes: { type: "string", default: "L1,L2,L3" }, "seed-dir": { type: "string" } },
});
const lanes = [...new Set(values.lanes.split(","))];
assert.ok(lanes.length && lanes.every((lane) => ["L1", "L2", "L3"].includes(lane)));
const version = execFileSync("opencode", ["--version"], { encoding: "utf8" }).trim();
assert.equal(version, "opencode v2.4.3");
const base = path.join(homedir(), ".local/state/opencode-om");
const root = path.join(base, "phase3");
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

async function run(lane) {
  const dir = path.join(out, lane);
  const project = path.join(dir, "project");
  const config = path.join(dir, "config");
  const traceFile = path.join(dir, "trace.jsonl");
  mkdirSync(project, { recursive: true, mode: 0o700 });
  mkdirSync(config, { mode: 0o700 });
  writeFileSync(traceFile, "", { mode: 0o600 });
  const seed =
    lane === "L2"
      ? seedInputs(values["seed-dir"] ?? path.join(base, "spikes/s5/run1/jobs"))
      : undefined;
  const seedFile = seed ? path.join(dir, "seed.json") : undefined;
  if (seedFile) writeJson(seedFile, seed.input);
  const failing = lane === "L3" ? await stub(dir) : undefined;
  writeJson(path.join(config, "opencode.json"), {
    model: `${PRIMARY.providerID}/${PRIMARY.id}`,
    snapshots: false,
    compaction: { auto: false, background: false },
    experimental: { full_codemode: false },
    tool_output: { max_bytes: 80_000, max_lines: 1_000 },
    permissions: [{ action: "om_fixture", resource: "*", effect: "allow" }],
    plugins: [{ package: import.meta.dirname, ...(failing && { options: { model: BROKEN } }) }],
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
  const password = randomBytes(24).toString("base64url");
  const log = createWriteStream(path.join(dir, "server.log"), { mode: 0o600 });
  const child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: project,
    env: {
      PATH: process.env.PATH,
      HOME: homedir(),
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      XDG_CONFIG_HOME: path.join(dir, "xdg-config"),
      XDG_CACHE_HOME: path.join(dir, "cache"),
      XDG_STATE_HOME: path.join(dir, "state"),
      OPENCODE_CONFIG_DIR: config,
      OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_FILEWATCHER: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_OM_TRACE: traceFile,
      OPENCODE_OM_LIVE_SEED: seedFile,
      OM_FIXTURE_KEY: failing ? "local-test-key" : undefined,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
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
  let api;
  let sessionID;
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
    api = async (method, route, body) => {
      const response = await fetch(`${url}${route}`, {
        method,
        headers: { authorization, "content-type": "application/json" },
        signal: AbortSignal.timeout(240_000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      assert.ok(
        response.ok,
        `${method} ${route}: ${response.status} ${await response.clone().text()}`,
      );
      return response.status === 204 ? undefined : (await response.json()).data;
    };
    const session = await api("POST", "/api/session", {
      title: `Observational Memory phase 3 ${lane}`,
      agent: "build",
      model: PRIMARY,
      location: { directory: project },
    });
    sessionID = session.id;
    const archive = () => api("PATCH", `/api/session/${sessionID}`, { archived: true });
    await archive();
    const prompt = async (text) => {
      await api("POST", `/api/session/${sessionID}/prompt`, { text });
      await archive();
      await api("POST", `/api/experimental/session/${sessionID}/wait`);
      const settled = await api("GET", `/api/session/${sessionID}`);
      const plugins = await api(
        "GET",
        `/api/plugin?location[directory]=${encodeURIComponent(project)}`,
      );
      const plugin = plugins.find(
        ({ id, source }) => id === "om.phase3.real" || source.path === import.meta.dirname,
      );
      writeJson(path.join(dir, "plugin.json"), plugin ?? null);
      assert.equal(plugin?.state.status, "active", JSON.stringify(plugin?.state));
      assert.equal(settled.outcome, "succeeded", `Primary ${lane} ${settled.outcome}`);
      assert.equal(settled.model?.providerID, PRIMARY.providerID);
      assert.equal(settled.model?.id, PRIMARY.id);
      assert.ok(settled.time.archived, `Session ${lane} was not archived`);
    };
    const traces = () => readTrace(traceFile);
    async function until(pred, label) {
      const deadline = Date.now() + 180_000;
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
    if (lane === "L2") {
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
    } else {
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
    }
    const entries = traces();
    const hooks = entries.filter(({ event }) => event === "hook");
    assert.ok(
      hooks.length &&
        hooks.every(
          ({ pendingTokens, activeTokens }) => pendingTokens < 60_000 && activeTokens < 44_000,
        ),
    );
    const maxNonBlockingHookMs = Math.max(...hooks.map(({ hookMs }) => hookMs));
    assert.ok(maxNonBlockingHookMs < 50, `Non-block hook exceeded 50ms: ${maxNonBlockingHookMs}`);
    assert.ok(!entries.some(({ event }) => event === "model-error"));
    return {
      lane,
      ...result,
      hooks: hooks.length,
      maxNonBlockingHookMs,
      coldModelErrors: entries.filter(
        ({ event, tag }) => event === "generate" && tag === "Generate.ModelNotFoundError",
      ).length,
    };
  } finally {
    try {
      if (sessionID) await api("PATCH", `/api/session/${sessionID}`, { archived: true });
    } finally {
      child.kill("SIGTERM");
      const ended = await Promise.race([
        closed.then(() => true),
        delay(5_000, false, { ref: false }),
      ]);
      if (!ended) {
        child.kill("SIGKILL");
        await closed;
      }
      log.end();
      await once(log, "finish");
      await failing?.close();
    }
  }
}

const outcomes = (await Promise.allSettled(lanes.map(run))).map((outcome, i) =>
  outcome.status === "fulfilled"
    ? { ok: true, ...outcome.value }
    : { ok: false, lane: lanes[i], error: String(outcome.reason) },
);
const summary = {
  version,
  head: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  outcomes,
};
writeJson(path.join(out, "summary.json"), summary);
console.log(JSON.stringify(summary, null, 2));
process.exitCode = outcomes.every(({ ok }) => ok) ? 0 : 1;
