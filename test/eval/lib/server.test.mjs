import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Host } from "@opencode/plugin/host";
import { expect, test, vi } from "vitest";
import {
  archiveSession,
  evalConfig,
  listMessages,
  runLanePool,
  startFailingProvider,
  startServer,
  waitForIdle,
} from "./server.mjs";

test("sets auto compaction and orders OM between the two captures", () => {
  const om = { package: "om" };
  const config = evalConfig({
    om,
    config: {
      compaction: { auto: false, background: true },
      experimental: { full_codemode: true },
    },
  });
  expect(config.compaction).toEqual({ auto: true, background: false });
  expect(config.experimental).toEqual({ full_codemode: false });
  expect(config.plugins.map(({ package: target }) => basename(target))).toEqual([
    "capture-pre",
    "om",
    "capture-post",
  ]);
  for (const position of [0, 2]) {
    const directory = config.plugins[position].package;
    const entry = Host.resolve({ directory }).server;
    expect(fileURLToPath(entry)).toBe(join(directory, "server.ts"));
  }
});

test("drives the authenticated API, archives, waits, and shuts down a local test process", async () => {
  const dir = mkdtempSync(join(tmpdir(), "om-eval-host-"));
  vi.stubEnv("USER", "eval-user");
  vi.stubEnv("LOGNAME", "eval-login");
  let host;
  try {
    writeFileSync(
      join(dir, "opencode"),
      `#!${process.execPath}
const { createServer } = require("node:http");
const seen = [];
const expected = "Basic " + Buffer.from("opencode:" + process.env.OPENCODE_SERVER_PASSWORD).toString("base64");
const server = createServer(async (request, response) => {
  if (request.headers.authorization !== expected) {
    response.writeHead(401).end();
    return;
  }
  let body = "";
  for await (const chunk of request) body += chunk;
  seen.push([request.method, request.url, body ? JSON.parse(body) : null]);
  if (request.url === "/missing") return response.writeHead(404).end("missing");
  if (request.url.endsWith("/wait")) return response.writeHead(204).end();
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ data: {
    seen,
    isolated: Boolean(process.env.OPENCODE_CONFIG_PROJECT_DISABLE),
    user: process.env.USER,
    login: process.env.LOGNAME,
    claudeDiscoveryDisabled: process.env.OPENCODE_DISABLE_CLAUDE_CODE === "1",
  } }));
});
server.listen(0, "127.0.0.1", () => console.log("server listening on http://127.0.0.1:" + server.address().port));
process.once("SIGTERM", () => server.close(() => process.exit(143)));
`,
      { mode: 0o700 },
    );
    host = await startServer({ dir, project: dir, config: dir, env: { PATH: dir } });
    await archiveSession(host.api, "synthetic");
    await waitForIdle(host.api, "synthetic");
    await expect(listMessages(host.api, "synthetic", 9)).resolves.toEqual({
      seen: [
        ["PATCH", "/api/session/synthetic", { archived: true }],
        ["POST", "/api/experimental/session/synthetic/wait", null],
        ["GET", "/api/session/synthetic", null],
        ["GET", "/api/session/synthetic/message?limit=9&order=asc", null],
      ],
      isolated: true,
      user: "eval-user",
      login: "eval-login",
      claudeDiscoveryDisabled: true,
    });
    await expect(host.api("GET", "/missing")).rejects.toThrow("404 missing");
    expect(await host.stop()).toBe(true);
    expect(readFileSync(join(dir, "server.log"), "utf8")).toMatch(/server listening on http/);
    expect(statSync(join(dir, "server.log")).mode & 0o777).toBe(0o600);
  } finally {
    vi.unstubAllEnvs();
    await host?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("records each forced HTTP 500 without a provider or a credential", async () => {
  const dir = mkdtempSync(join(tmpdir(), "om-eval-fail-"));
  let stub;
  try {
    stub = await startFailingProvider(dir);
    expect(stub.requests()).toEqual([]);
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await fetch(`${stub.baseURL}/chat/completions`, {
        method: "POST",
        body: "{}",
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ error: { type: "server_error" } });
    }
    expect(stub.requests().map(({ method, path, status }) => [method, path, status])).toEqual(
      Array.from({ length: 3 }, () => ["POST", "/v1/chat/completions", 500]),
    );
    expect(statSync(join(dir, "stub.jsonl")).mode & 0o777).toBe(0o600);
  } finally {
    await stub?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reports an unsolicited exit from a ready OpenCode process as a crash", async () => {
  const dir = mkdtempSync(join(tmpdir(), "om-eval-crash-"));
  let host;
  try {
    writeFileSync(
      join(dir, "opencode"),
      `#!${process.execPath}
const { createServer } = require("node:http");
const server = createServer(() => process.exit(42));
server.listen(0, "127.0.0.1", () => console.log("server listening on http://127.0.0.1:" + server.address().port));
`,
      { mode: 0o700 },
    );
    host = await startServer({ dir, project: dir, config: dir, env: { PATH: dir } });
    await expect(host.api("GET", "/")).rejects.toThrow();
    await expect(host.stop()).rejects.toMatchObject({ productCrash: { code: 42, signal: null } });
  } finally {
    await host?.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs at most four lanes and reports failures and per-lane load in selection order", async () => {
  const lanes = ["a", "b", "c", "d", "e", "f"];
  const release = Promise.withResolvers();
  let active = 0;
  let peak = 0;
  const result = runLanePool(lanes, async (lane) => {
    active++;
    peak = Math.max(peak, active);
    await release.promise;
    active--;
    if (lane === "c") throw new Error("synthetic failure");
    return { status: "passed" };
  });
  expect(active).toBe(4);
  release.resolve();
  const outcomes = await result;
  expect(peak).toBe(4);
  expect(outcomes.map(({ lane, status }) => [lane, status])).toEqual(
    lanes.map((lane) => [lane, lane === "c" ? "failed" : "passed"]),
  );
  for (const { load } of outcomes) {
    expect(load.start.cpuCount).toBeGreaterThan(0);
    expect(load.end.oneMinute).toBeGreaterThanOrEqual(0);
  }
});
