import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { OM_RPC } from "../../../src/rpc.ts";

export const PHASE6 = ["L16", "L17"];
const OBSERVATION = "The phase six fixture records the active observation.";
const REFRESHED = "A newer observation arrived.";

export const phase6Seed = (lane) =>
  lane === "L17"
    ? [{ groups: [`- ${OBSERVATION}`] }, { user: "OM_REFRESH", groups: [`- ${REFRESHED}`] }]
    : [];

function save(dir, name, data) {
  writeFileSync(path.join(dir, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`, {
    mode: 0o600,
  });
}

async function within(read, ms) {
  const deadline = Date.now() + ms;
  do {
    const value = await read();
    if (value) return value;
    await delay(80);
  } while (Date.now() < deadline);
}

async function until(read, label, ms = 30_000) {
  const value = await within(read, ms);
  if (value) return value;
  throw new Error(`${label} did not appear`);
}

async function pluginActive({ api }, directory) {
  await until(async () => {
    const plugins = await api(
      "GET",
      `/api/plugin?${new URLSearchParams({ "location[directory]": directory })}`,
    );
    const fixture = plugins.find(({ id }) => id === "om.live.real");
    if (fixture?.state.status === "error") throw new Error(JSON.stringify(fixture.state));
    return fixture?.state.status === "active" && fixture;
  }, "OM fixture registration");
}

async function rpc({ host, project, sessionID }, method, id = sessionID, directory = project) {
  const response = await host.request(
    `/api/rpc/${OM_RPC.id}/${method}?${new URLSearchParams({ "location[directory]": directory })}`,
    {
      method: "POST",
      body: JSON.stringify({ input: { sessionID: id } }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  const body = await response.json();
  return response.ok ? body.output : body;
}

const status = (input, id, directory) => rpc(input, "status", id, directory);

async function rpcLane(input) {
  const { api, own, dir, host, project, sessionID, model, terra } = input;
  const before = await status(input);
  assert.equal(before?.pendingTokens, null, JSON.stringify(before));
  const child = await api("POST", "/api/session", {
    parentID: sessionID,
    title: "OM status child",
    agent: "build",
    model,
    location: { directory: project },
  }).then(own);
  assert.equal(await status(input, child), null);
  const wrong = path.join(dir, "wrong-location");
  mkdirSync(wrong);
  await pluginActive(input, wrong);
  assert.deepEqual((({ type, data }) => ({ type, data }))(await status(input, sessionID, wrong)), {
    type: "wrong_location",
    data: { directory: project },
  });

  const owner = new AbortController();
  const changed = [];
  const response = await host.request("/api/event", { signal: owner.signal });
  assert.ok(response.ok && response.body);
  const feed = (async () => {
    let buffer = "";
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const messages = buffer.split("\n\n");
      buffer = messages.pop();
      for (const message of messages) {
        const data = message.split("\n").find((line) => line.startsWith("data: "));
        if (!data) continue;
        const event = JSON.parse(data.slice(6));
        if (event.type === `rpc.${OM_RPC.id}.changed` && event.data.sessionID === sessionID) {
          assert.equal(event.location.directory, project);
          changed.push(event.data.status);
        }
      }
    }
  })().catch((error) => {
    if (!owner.signal.aborted) throw error;
  });
  try {
    await input.prompt(
      "Call om_fixture once with bulk=true and batch=1. Repeat the fact and finish.",
    );
    const fallback = await until(
      () => changed.find(({ lastFallback }) => lastFallback?.servedBy === terra),
      "terra fallback",
      120_000,
    );
    await input.prompt(
      "Use om_fixture five times with bulk=true, once for each batch 2 through 6 in order. Make exactly one call at a time and wait for its result before asking for the next batch. Then list those five facts and finish.",
    );
    if (!changed.some(({ memoryTokens }) => memoryTokens > 0))
      await input.prompt("List the six recorded facts again. Do not use tools.");
    const final = await status(input);
    assert.ok(final.memoryTokens > 0, JSON.stringify(final));
    await until(() => changed.at(-1)?.at === final.at, "final changed snapshot");
    const firstBuffer = changed.findIndex(({ work }) => work.observing === "buffer");
    const firstFallback = changed.indexOf(fallback);
    const firstMemory = changed.findIndex(({ memoryTokens }) => memoryTokens > 0);
    assert.ok(firstBuffer >= 0 && firstBuffer < firstFallback && firstFallback < firstMemory);
    assert.deepEqual(changed.at(-1), final);
    save(dir, "rpc", {
      before,
      final,
      changed,
      wrong_location: { directory: project },
      child: null,
    });
    return {
      pendingBefore: before.pendingTokens,
      firstBuffer,
      firstFallback,
      firstMemory,
      memoryTokens: final.memoryTokens,
      events: changed.length,
    };
  } finally {
    owner.abort();
    await feed;
  }
}

async function bounded(promise, label, ms = 8_000) {
  const signal = AbortSignal.timeout(ms);
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(new Error(`${label} timed out`)), {
        once: true,
      }),
    ),
  ]);
}

async function tuiLane(input) {
  const { host, config, dir, project, sessionID } = input;
  const state = path.join(dir, "tui-state");
  const registry = path.join(state, "opencode-drive", "instances");
  mkdirSync(registry, { recursive: true });
  save(registry, "om", {
    endpoints: { ui: "ws://127.0.0.1:0", backend: "ws://127.0.0.1:0" },
    viewport: { cols: 140, rows: 40 },
  });
  const log = createWriteStream(path.join(dir, "tui.log"), { mode: 0o600 });
  const tui = spawn("opencode", ["--server", host.url, "--session", sessionID, project], {
    cwd: project,
    env: {
      ...process.env,
      TERM: "xterm-256color",
      OPENCODE_PASSWORD: host.password,
      OPENCODE_CONFIG_DIR: config,
      OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      OPENCODE_DRIVE: "om",
      OPENCODE_DRIVE_RENDERER: "headless",
      XDG_CONFIG_HOME: path.join(dir, "xdg-config"),
      XDG_CACHE_HOME: path.join(dir, "cache"),
      XDG_STATE_HOME: state,
    },
  });
  const closed = once(tui, "close");
  const ready = Promise.withResolvers();
  let startup = "";
  for (const stream of [tui.stdout, tui.stderr])
    stream.on("data", (chunk) => {
      log.write(chunk);
      if (startup === undefined) return;
      startup += chunk;
      const url = startup.match(/opencode drive ui websocket: (ws:\/\/\S+)/)?.[1];
      if (url) {
        startup = undefined;
        ready.resolve(url);
      }
    });
  let socket;
  try {
    const url = await bounded(
      Promise.race([
        ready.promise,
        closed.then(([code]) => {
          throw new Error(`TUI exited before Drive readiness (${code})`);
        }),
      ]),
      "Drive startup",
      30_000,
    );
    socket = new WebSocket(url);
    await bounded(once(socket, "open"), "Drive connection");
    let nextID = 0;
    async function call(method, params) {
      const id = ++nextID;
      const reply = Promise.withResolvers();
      const listener = ({ data }) => {
        const message = JSON.parse(data);
        if (message.id !== id) return;
        if (message.error) reply.reject(new Error(JSON.stringify(message.error)));
        else reply.resolve(message.result);
      };
      socket.addEventListener("message", listener);
      try {
        socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        return await bounded(reply.promise, method);
      } finally {
        socket.removeEventListener("message", listener);
      }
    }
    const hello = await call("simulation.handshake", {
      client: { name: "om-live", version: "1" },
      expectedRole: "ui",
      offeredVersions: [1],
      requiredCapabilities: [
        "ui.type",
        "ui.enter",
        "ui.capture",
        "ui.resize",
        "ui.press",
        "ui.mouse",
      ],
      optionalCapabilities: [],
    });
    assert.equal(hello.role, "ui");
    async function snapshot(name) {
      const frame = await call("ui.capture");
      const lines = frame.lines.map(({ spans }) => spans.map(({ text }) => text).join(""));
      save(dir, name, frame);
      return { frame, lines };
    }
    async function capture(name, match) {
      return until(async () => {
        const { frame, lines } = await snapshot(name);
        const line = lines.find(match);
        if (line) return { frame, line: line.trim() };
      }, name);
    }
    async function observations(typedFrame) {
      await call("ui.type", { text: "/om observations" });
      if (typedFrame) await capture(typedFrame, (line) => line.includes("/om observations"));
      await call("ui.enter");
    }
    const regressions = [];
    const initial = await capture("footer-before", (line) => line.includes("OM –/30.0k"));
    await input.prompt("Reply with READY. No tools.");
    const live = await capture("footer-live", (line) => /OM \d+(?:\.\d+k)?\/30\.0k/.test(line));
    assert.notEqual(live.line, initial.line);
    await call("ui.type", { text: "/om" });
    await capture("slash-menu", (line) => line.includes("/om") && line.includes("active memory"));
    await call("ui.enter");
    await call("ui.enter");
    await capture("report", (line) => line.includes("Observational memory"));
    await call("ui.press", { key: "escape" });
    await observations();
    await capture("observations", (line) => line.includes("Active observations"));
    await capture("observations-content", (line) => line.includes(OBSERVATION));
    await input.prompt("OM_REFRESH. Reply with READY. No tools.");
    assert.ok((await rpc(input, "observations")).text.includes(REFRESHED));
    await call("ui.mouse", { action: "down", x: 5, y: 8 });
    const composer = await call("ui.mouse", { action: "up", x: 5, y: 8 });
    assert.equal(composer.focused.editor, true, "The session composer must own focus");
    await observations("observations-refresh-command");
    const refreshed = await within(async () => {
      const { lines } = await snapshot("observations-refresh");
      return lines.some((line) => line.includes(REFRESHED));
    }, 4_000);
    if (!refreshed) regressions.push("Repeating /om observations left the old panel text");
    await input.prompt(
      "Call om_fixture once with bulk=true and batch=1. Repeat the fact and finish.",
    );
    const warning = await until(
      async () => {
        const current = await status(input);
        return current.lastFallback?.servedBy === input.terra && current.line;
      },
      "fallback warning for truncation",
      120_000,
    );
    await call("ui.resize", { cols: 60, rows: 40 });
    await capture("observations-narrow", (line) => line.includes("esc close"));
    await call("ui.press", { key: "escape" });
    const narrow = await capture(
      "footer-narrow",
      (line) => line.includes("OM ") && line.includes("...") && line.includes("(/om)"),
    );
    assert.equal(narrow.frame.cols, 60);
    assert.equal(
      narrow.frame.lines.filter(({ spans }) => spans.some(({ text }) => text.includes("OM ")))
        .length,
      1,
    );
    assert.ok(!narrow.line.includes(warning), "The 60-column footer must truncate the warning");
    const failure = path.join(dir, "observations.fail");
    writeFileSync(failure, "", { mode: 0o600 });
    try {
      await observations();
      await until(
        () =>
          input
            .traces()
            .find(
              ({ event, sessionID: id }) => event === "observations-rejected" && id === sessionID,
            ),
        "rejected observations RPC",
      );
      const { lines } = await snapshot("observations-rejected");
      if (!lines.some((line) => line.includes("OM ") && line.includes("(/om)"))) {
        regressions.push(
          "A failed observations RPC hid the composer behind a blank fullscreen panel",
        );
        await call("ui.press", { key: "escape" });
      }
    } finally {
      unlinkSync(failure);
    }
    await call("ui.resize", { cols: 140, rows: 40 });
    await capture("move-before", (line) => line.includes("OM ") && line.includes("(/om)"));
    const previous = await status(input);
    const destination = path.join(dir, "no-om-location");
    mkdirSync(destination);
    await input.api("POST", `/api/session/${sessionID}/move`, { directory: destination });
    await until(
      async () =>
        (await input.api("GET", `/api/session/${sessionID}`)).location.directory === destination,
      "session move",
    );
    await pluginActive(input, destination);
    assert.equal((await status(input, sessionID, destination)).type, "rpc.unavailable");
    await capture(
      "move-observed",
      (line) => line.includes("Moved to") && line.includes("no-om-location"),
    );
    const hasFooter = (lines) => lines.some((line) => /\bOM \S+\/30/.test(line));
    if (hasFooter((await snapshot("move-after")).lines)) {
      regressions.push("Moving the same session left the previous location's OM footer");
    }
    save(dir, "delayed-status", previous);
    try {
      assert.equal(await rpc(input, "observations"), null);
    } finally {
      unlinkSync(path.join(dir, "delayed-status.json"));
    }
    assert.ok(
      input
        .traces()
        .some(
          ({ event, directory }) => event === "delayed-status-emitted" && directory === project,
        ),
    );
    const leaked = await within(
      async () => hasFooter((await snapshot("move-delayed-status")).lines),
      1_500,
    );
    if (leaked)
      regressions.push("A changed event from the previous location restored the old footer");
    assert.deepEqual(regressions, [], regressions.join("; "));
    return {
      initialFooter: initial.line,
      liveFooter: live.line,
      narrowFooter: narrow.line,
      cols: narrow.frame.cols,
      reviewChecks: { refresh: true, failedOpen: true, move: true },
    };
  } finally {
    socket?.close();
    tui.kill();
    if (!(await Promise.race([closed.then(() => true), delay(5_000, false, { ref: false })]))) {
      tui.kill("SIGKILL");
      await closed;
    }
    log.end();
    await once(log, "finish");
  }
}

export async function phase6(lane, input) {
  await pluginActive(input, input.project);
  return lane === "L16" ? rpcLane(input) : tuiLane(input);
}
