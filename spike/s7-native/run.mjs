import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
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
import { pool } from "../lib/oc.mjs";

const ref = (providerID, id) => ({ providerID, id });
const openai = ref("openai", "gpt-6.1-sol");
const claude = ref("claude-agent", "haiku");
const wide = ref("s7a", "wide");
const tight = ref("s7a", "tight");
const other = ref("s7b", "wide");
const narrow = ref("s7b", "tight");
const cases = {
  C1: { model: openai, action: "manual" },
  C2: { model: tight, action: "overflow", auto: true, buffer: 1000 },
  C3: { model: tight, action: "threshold", auto: true, buffer: 12000 },
  C4: { model: tight, action: "reuse", auto: true, buffer: 12000, background: true, cap: 45_000 },
  C5a: { model: wide, action: "switch-after", next: other },
  C5b: { model: wide, action: "switch-before", next: narrow, auto: true, buffer: 12000 },
  C6: { model: claude, action: "manual" },
  C7: {
    model: tight,
    action: "threshold",
    auto: true,
    buffer: 12000,
    compactor: other,
    cap: 45_000,
  },
};
const ids = process.argv.length > 2 ? [...new Set(process.argv.slice(2))] : Object.keys(cases);
assert(
  ids.every((id) => Object.hasOwn(cases, id)),
  "Expected one or more of C1 C2 C3 C4 C5a C5b C6 C7",
);
const version = execFileSync("opencode", ["--version"], { encoding: "utf8" }).trim();
assert.equal(version, "opencode v2.4.3");
process.umask(0o077);
const base = path.join(homedir(), ".local/state/opencode-om/spikes/s7");
mkdirSync(base, { recursive: true });
const root = mkdtempSync(path.join(base, "run-"));
const tag = randomUUID();
const save = (dir, name, value) =>
  writeFileSync(path.join(dir, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
const jsonl = (file, value) => appendFileSync(file, `${JSON.stringify(value)}\n`);
const read = (file) =>
  existsSync(file)
    ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse)
    : [];
const matching = (a, b) => a.providerID === b.providerID && a.id === b.id;
const marker = (name, padding = 0) =>
  `S7_${name}. Reply with exactly OK. No tools. ${"z".repeat(padding)}`;
const keep = "S7_KEEP. Call s7_fixture exactly once, then reply with exactly OK.";
const summarizer =
  /summarize the conversation above into a structured summary|Update the existing checkpoint in the conversation above/;
const stepCap = 16;

console.log(`S7 evidence: ${root} (${version})`);
save(root, "run", { version, cases: ids, tag, maxConcurrent: 4 });

async function stub(dir, id, spec) {
  let rejected = false;
  let requests = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const providerID = req.url.split("/")[1];
    const messages = body.messages ?? [];
    const last = messages.findLast(({ role }) => role === "user")?.content;
    const lastUser = JSON.stringify(last ?? "");
    const sendTool = lastUser.includes("S7_KEEP") && messages.at(-1)?.role === "user";
    const overflow = spec.action === "overflow" && !rejected && lastUser.includes("S7_REQ");
    const capped = spec.cap && ++requests > stepCap;
    const status = capped ? 400 : overflow ? 400 : 200;
    jsonl(path.join(dir, "stub.jsonl"), {
      at: Date.now(),
      providerID,
      status,
      overflow,
      capped,
      body,
    });
    if (capped || overflow) {
      rejected ||= overflow;
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: capped ? "s7_cap" : "context_length_exceeded" } }));
      return;
    }
    const usage =
      ["C3", "C7"].includes(id) && lastUser.includes("S7_READY")
        ? 11850
        : id === "C4" && lastUser.includes("S7_GROW")
          ? 11000
          : id === "C4"
            ? 4000
            : 500;
    const delta = sendTool
      ? {
          tool_calls: [
            {
              index: 0,
              id: "call_s7_fixture",
              type: "function",
              function: { name: "s7_fixture", arguments: "{}" },
            },
          ],
        }
      : {
          content: summarizer.test(lastUser) ? "## Objective\nUnexpected S7 summarizer send" : "OK",
        };
    const frame = (choices, usage) =>
      `data: ${JSON.stringify({ id: `s7-${randomUUID()}`, object: "chat.completion.chunk", model: body.model, choices, usage })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      frame([{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }]) +
        frame([{ index: 0, delta: {}, finish_reason: sendTool ? "tool_calls" : "stop" }]) +
        frame([], { prompt_tokens: usage, completion_tokens: 7, total_tokens: usage + 7 }) +
        "data: [DONE]\n\n",
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const models = Object.fromEntries(
    [
      ["wide", 128000],
      ["tight", 24000],
    ].map(([id, context]) => [
      id,
      {
        name: id,
        capabilities: { input: ["text"], output: ["text"], tools: true },
        limit: { context, output: 1000 },
      },
    ]),
  );
  return {
    providers: Object.fromEntries(
      ["s7a", "s7b"].map((id) => [
        id,
        {
          name: id,
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: `http://127.0.0.1:${server.address().port}/${id}/v1` },
          env: ["OM_S7_STUB_KEY"],
          models,
        },
      ]),
    ),
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

async function serve({ dir, project, id, config, trace }) {
  const configDir = path.join(dir, "config");
  mkdirSync(configDir);
  save(configDir, "opencode", config);
  const password = randomUUID();
  const env = {
    HOME: homedir(),
    PATH: process.env.PATH,
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    XDG_CONFIG_HOME: path.join(dir, "xdg-config"),
    XDG_CACHE_HOME: path.join(dir, "cache"),
    XDG_STATE_HOME: path.join(dir, "state"),
    OPENCODE_CONFIG_DIR: configDir,
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_FILEWATCHER: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_SERVER_PASSWORD: password,
    OM_S7_TRACE: trace,
    OM_S7_CASE: id,
    OM_S7_STUB_KEY: "fixture-only",
  };
  const child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: project,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const ready = Promise.withResolvers();
  const closed = once(child, "close");
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      appendFileSync(path.join(dir, "server.log"), chunk);
      if (output === undefined) return;
      output += chunk;
      const url = output.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
      if (url) {
        output = undefined;
        ready.resolve(url);
      }
    });
  async function stop() {
    const signal = (name) => {
      try {
        process.kill(-child.pid, name);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    };
    if (child.exitCode === null && child.signalCode === null) signal("SIGTERM");
    if (!(await Promise.race([closed.then(() => true), delay(3_000, false, { ref: false })]))) {
      signal("SIGKILL");
      await closed;
    }
  }
  try {
    const url = await Promise.race([
      ready.promise,
      closed.then(([code]) => {
        throw new Error(`OpenCode exited before readiness (${code})`);
      }),
      delay(30_000, undefined, { ref: false }).then(() => {
        throw new Error("OpenCode startup timed out");
      }),
    ]);
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    const request = (method, route, body, signal = AbortSignal.timeout(10_000)) =>
      fetch(`${url}${route}`, {
        method,
        headers: { authorization, "content-type": "application/json" },
        signal,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    async function api(method, route, body, signal) {
      const response = await request(method, route, body, signal);
      assert(
        response.ok,
        `${method} ${route}: ${response.status} ${await response.clone().text()}`,
      );
      if (response.status === 204) return;
      const value = await response.json();
      return value.data ?? value;
    }
    return { api, request, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

function eventFeed(host, sessionID, file) {
  const cancel = new AbortController();
  const ready = Promise.withResolvers();
  const ended = (async () => {
    const response = await host.request("GET", "/api/event", undefined, cancel.signal);
    assert(response.ok, `Event subscription returned ${response.status}`);
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let end = buffer.search(/\r?\n\r?\n/); end >= 0; end = buffer.search(/\r?\n\r?\n/)) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, "");
        const data = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5))
          .join("\n");
        if (!data) continue;
        const event = JSON.parse(data);
        if (event.type === "server.connected") {
          jsonl(file, { type: event.type, at: Date.now() });
          ready.resolve();
        } else if (event.data?.sessionID === sessionID) jsonl(file, { ...event, at: Date.now() });
      }
    }
    throw new Error("Event subscription ended early");
  })().catch((error) => {
    if (!cancel.signal.aborted) {
      jsonl(file, { type: "probe.event-feed-error", error: error.message });
      ready.reject(error);
    }
  });
  return {
    ready: ready.promise,
    close: async () => {
      cancel.abort();
      await ended;
    },
  };
}

function observeBody(body) {
  const items = body.input ?? body.response?.input ?? body.messages ?? [];
  const has = (item, text) => JSON.stringify(item).includes(text);
  return {
    shape: items.map(({ role, type }) => role ?? type ?? "?").join(" "),
    markers: items.flatMap((item) =>
      [...new Set(JSON.stringify(item).match(/S7_[A-Z_]+/g) ?? [])].map(
        (text) => `${item.role ?? item.type}:${text}`,
      ),
    ),
    requestAsUser: items.some(
      (item) =>
        item.role === "user" && has(item, "S7_REQ") && !has(item, "<conversation-checkpoint>"),
    ),
    checkpoint: items.some((item) => has(item, "<conversation-checkpoint>")),
    toolCall: items.some(
      (item) =>
        item.type === "function_call" ||
        item.tool_calls?.some(({ function: f }) => f.name === "s7_fixture") ||
        (Array.isArray(item.content) && item.content.some((part) => part.type === "tool-call")),
    ),
    toolResult: items.some(
      (item) =>
        (item.role === "tool" || item.type === "function_call_output") &&
        has(item, "S7_TOOL_RESULT"),
    ),
  };
}

function collect(dir, trace, sessionID) {
  let phase;
  const hooks = [];
  const bodies = [];
  const contexts = [];
  const events = read(path.join(dir, "events.jsonl"));
  for (const { kind, ...entry } of read(trace).filter((event) => event.sessionID === sessionID)) {
    if (kind === "driver") phase = entry.phase;
    if (kind === "compaction") {
      const { n, model, running, keepID, window, capped } = entry;
      hooks.push({
        phase,
        n,
        model,
        running,
        keepID,
        window: window && observeBody({ messages: window }),
        capped,
      });
    }
    if (kind === "context") contexts.push({ phase, model: entry.model, ...observeBody(entry) });
    if (kind === "http.response")
      bodies.push({ phase, status: entry.status, kind: entry.requestKind, model: entry.model });
    if (["http.request", "ws.send"].includes(kind) && entry.body)
      bodies.push({
        phase,
        transport: kind,
        kind: entry.requestKind,
        model: entry.model,
        ...observeBody(entry.body),
      });
  }
  const stubBodies = read(path.join(dir, "stub.jsonl")).map(({ body, ...entry }) => ({
    ...entry,
    ...observeBody(body),
  }));
  return {
    hooks,
    bodies,
    contexts,
    stubBodies,
    deltaCount: events.filter(({ type }) => type === "session.compaction.delta").length,
    summarizerBodies: read(trace).filter(
      ({ body }) => body && summarizer.test(JSON.stringify(body)),
    ).length,
    compactionEvents: events
      .filter(
        ({ type }) => type.startsWith("session.compaction.") && type !== "session.compaction.delta",
      )
      .map(({ type, data }) => ({
        type,
        reason: data.reason,
        model: data.model,
        error: data.error,
      })),
    eventFeed: events.filter(({ type }) =>
      ["server.connected", "probe.event-feed-error"].includes(type),
    ),
  };
}

function claudeWitness(project) {
  const configDir = path.join(homedir(), ".claude");
  const projectDir = path.join(configDir, "projects", project.replace(/[^a-zA-Z0-9-]/g, "-"));
  if (!existsSync(projectDir)) return { projectDir, transcripts: [] };
  const transcripts = readdirSync(projectDir)
    .filter((file) => file.endsWith(".jsonl"))
    .flatMap((file) => {
      const users = read(path.join(projectDir, file)).filter(
        ({ type, message }) =>
          type === "user" && /\bS7_(DROP|KEEP|REQ|FOLLOW)\b/.test(JSON.stringify(message)),
      );
      return users.length
        ? [
            {
              file,
              users: users.map(({ message, uuid }) => ({
                uuid,
                role: message.role,
                content: message.content,
              })),
            },
          ]
        : [];
    });
  return { projectDir, transcripts };
}

async function run(id) {
  const spec = cases[id];
  const dir = path.join(root, id);
  const project = path.join(dir, "project");
  mkdirSync(project, { recursive: true });
  const trace = path.join(dir, "hooks.jsonl");
  const metadata = { s7Probe: { tag, id } };
  const title = `S7 native probe ${id} ${tag}`;
  let fixture;
  let host;
  let sessionID;
  let feed;
  let stage = "setup";
  let error;
  let cleanup = "not-created";
  let timeCap;
  let verifyCap;
  const deadline = AbortSignal.timeout(spec.cap ?? 240_000);
  const call = (method, endpoint, payload) => host.api(method, endpoint, payload, deadline);
  const route = (suffix = "") => `/api/session/${sessionID}${suffix}`;
  const mark = (phase) => {
    stage = phase;
    jsonl(trace, { kind: "driver", phase, sessionID, at: Date.now() });
  };
  async function settled(name, suffix, payload) {
    mark(name);
    save(dir, `${name}-admission`, await call("POST", route(suffix), payload));
    await call("PATCH", route(), { archived: true });
    await call("POST", `/api/experimental/session/${sessionID}/wait`);
    const state = await call("GET", route());
    save(dir, `${name}-session`, state);
    assert(state.time.archived, "Probe unexpectedly unarchived");
    const capped =
      spec.cap && read(trace).some((entry) => entry.kind === "compaction" && entry.capped);
    assert.equal(
      state.outcome,
      capped ? "interrupted" : "succeeded",
      `${name} did not settle as expected`,
    );
    const rows = await call("GET", route("/context"));
    save(dir, `${name}-rows`, rows);
    return rows;
  }
  const prompt = (name, text) => settled(name, "/prompt", { text });
  try {
    const real = [openai, claude].some((model) => matching(model, spec.model));
    if (!real) fixture = await stub(dir, id, spec);
    const providers = real
      ? matching(openai, spec.model)
        ? { openai: { settings: { transport: "http", compaction: { type: "summary" } } } }
        : {}
      : fixture.providers;
    host = await serve({
      dir,
      project,
      id,
      trace,
      config: {
        model: `${spec.model.providerID}/${spec.model.id}`,
        snapshots: false,
        warming: false,
        compaction: {
          auto: spec.auto ?? false,
          background: spec.background ?? false,
          buffer: spec.buffer,
          keep: { tokens: 0 },
        },
        plugins: [path.join(import.meta.dirname, "plugin")],
        permissions: [
          { action: "*", resource: "*", effect: "deny" },
          { action: "s7_fixture", resource: "*", effect: "allow" },
        ],
        experimental: { full_codemode: false },
        providers,
        ...(spec.compactor && {
          agents: { compaction: { model: `${spec.compactor.providerID}/${spec.compactor.id}` } },
        }),
      },
    });
    const session = await call("POST", "/api/session", {
      title,
      metadata,
      model: spec.model,
      agent: "build",
      location: { directory: project },
    });
    sessionID = session.id;
    assert.equal(session.metadata?.s7Probe?.tag, tag);
    await call("PATCH", route(), { archived: true });
    feed = eventFeed(host, sessionID, path.join(dir, "events.jsonl"));
    await Promise.race([
      feed.ready,
      delay(8_000, undefined, { ref: false }).then(() => {
        throw new Error("No server.connected event");
      }),
    ]);
    const expected = [spec.model, spec.next, spec.compactor].filter(Boolean);
    const readyBy = Date.now() + (spec.cap ? 12_000 : 45_000);
    let catalog;
    let selected;
    do {
      catalog = await call(
        "GET",
        `/api/model?types=chat&location[directory]=${encodeURIComponent(project)}`,
      );
      selected = catalog.filter((model) => expected.some((item) => matching(model, item)));
      if (selected.length === expected.length) break;
      await delay(250);
    } while (Date.now() < readyBy);
    save(
      dir,
      "catalog-ids",
      catalog.map(({ providerID, id }) => `${providerID}/${id}`),
    );
    save(
      dir,
      "models",
      selected.map(({ providerID, id, limit, compaction }) => ({
        providerID,
        id,
        limit,
        compaction,
      })),
    );
    assert.equal(
      selected.length,
      expected.length,
      "A requested model is missing from the live catalog",
    );
    if (spec.cap) {
      timeCap = setTimeout(() => {
        void host.stop();
      }, spec.cap);
      timeCap.unref();
      verifyCap = setInterval(() => {
        if (!read(trace).some(({ capped }) => capped)) return;
        clearInterval(verifyCap);
        void host.api("POST", route("/interrupt"), { resume: false }).catch(() => {});
      }, 50);
      verifyCap.unref();
    }
    await prompt("drop", marker("DROP", spec.action === "switch-before" ? 60_000 : 200));
    await prompt("keep", keep);
    assert(
      read(trace).some(({ kind }) => kind === "tool"),
      "The seeded tool call did not run",
    );

    switch (spec.action) {
      case "manual":
      case "switch-after":
        await prompt("request", marker("REQ"));
        await settled("manual", "/compact", {});
        if (spec.next) await call("POST", route("/model"), { model: spec.next });
        await prompt("follow", marker("FOLLOW"));
        break;
      case "overflow":
        await prompt("trigger", marker("REQ"));
        break;
      case "threshold":
        await prompt("ready", marker("READY"));
        await prompt("trigger", marker("REQ", 2200));
        break;
      case "reuse": {
        await prompt("grow", marker("GROW"));
        const waitUntil = Date.now() + 5_000;
        while (
          !read(trace).some(({ kind, running }) => kind === "compaction" && running.length === 0)
        ) {
          assert(Date.now() < waitUntil, "No background compaction hook before the trigger");
          await delay(50);
        }
        save(dir, "held-rows", await call("GET", route("/context")));
        await prompt("trigger", marker("REQ", 5200));
        break;
      }
      case "switch-before":
        await call("POST", route("/model"), { model: spec.next });
        await prompt("trigger", marker("REQ"));
        break;
    }
    if (id === "C6") save(dir, "claude-witness", claudeWitness(project));
  } catch (cause) {
    error = { stage, name: cause.name, message: cause.message };
    if (id === "C6") save(dir, "claude-witness", claudeWitness(project));
  } finally {
    clearTimeout(timeCap);
    clearInterval(verifyCap);
    if (host && sessionID) {
      try {
        const signal = AbortSignal.timeout(6_000);
        const state = await host.api("GET", route(), undefined, signal);
        assert.equal(state.metadata?.s7Probe?.tag, tag);
        assert.equal(state.metadata?.s7Probe?.id, id);
        assert.equal(state.location?.directory, project);
        await host.api("PATCH", route(), { archived: true }, signal);
        cleanup = "archived";
        const archived = await host.api("GET", route(), undefined, signal);
        assert(archived.time.archived);
        save(dir, "cleanup-archived", {
          id: sessionID,
          metadata: archived.metadata,
          archived: archived.time.archived,
        });
        await host.api("DELETE", route(), undefined, signal);
        const gone = await host.request("GET", route(), undefined, signal);
        assert.equal(gone.status, 404);
        cleanup = "deleted";
      } catch (cause) {
        save(dir, "cleanup-error", { sessionID, message: cause.message });
        if (cleanup !== "archived") cleanup = "unknown";
      }
    }
    await feed?.close();
    await host?.stop();
    fixture?.close();
  }
  return { id, sessionID, cleanup, error, ...collect(dir, trace, sessionID) };
}

const results = await pool(ids, 4, async (id) => {
  const result = await run(id);
  save(path.join(root, id), "result", result);
  console.log(
    JSON.stringify({
      id,
      cleanup: result.cleanup,
      error: result.error,
      hooks: result.hooks.map(({ phase, n, running, capped }) => ({ phase, n, running, capped })),
      deltaCount: result.deltaCount,
      summarizerBodies: result.summarizerBodies,
    }),
  );
  return result;
});
save(root, "results", results);
