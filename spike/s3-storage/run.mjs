import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { api, startServer } from "../lib/oc.mjs";

const port = 47331;
const root = path.join(homedir(), ".local/state/opencode-om/spikes/s3");
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(path.join(root, "run-"));
const plugin = path.resolve(import.meta.dirname, "plugin");
Object.assign(process.env, {
  XDG_CONFIG_HOME: path.join(dir, "xdg-config"),
  XDG_DATA_HOME: path.join(dir, "data"),
  XDG_CACHE_HOME: path.join(dir, "cache"),
  XDG_STATE_HOME: path.join(dir, "state"),
  OPENCODE_CONFIG: "",
  OPENCODE_CONFIG_CONTENT: "{}",
  OPENCODE_CONFIG_PROJECT_DISABLE: "1",
  OPENCODE_DB: path.join(dir, "opencode.sqlite"),
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_FILEWATCHER: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_SIMULATE: "0",
  OPENCODE_TEST_HOME: dir,
});
assert.match(execFileSync("opencode", ["--version"], { encoding: "utf8" }), /\bv2\.4\.3\b/);

async function phase(name) {
  const server = await startServer({
    dir,
    port,
    plugins: [plugin],
    env: { OM_S3_OUT: dir, OM_S3_PHASE: name },
  });
  try {
    await api(server.url, "GET", "/api/plugin");
    const file = path.join(dir, `${name}.json`);
    const error = path.join(dir, "error.json");
    for (let i = 0; i < 600 && !existsSync(file) && !existsSync(error); i++) await setTimeout(100);
    if (existsSync(error)) throw new Error(readFileSync(error, "utf8"));
    assert.ok(existsSync(file), `S3 ${name} setup did not write evidence; see ${dir}/server.log`);
    const result = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(result.pid ?? result.readerPID, server.child.pid);
    return result;
  } finally {
    const exited = once(server.child, "exit");
    server.stop();
    await exited;
  }
}

console.log(`Evidence: ${dir}`);
const seed = await phase("seed");
const restart = await phase("reopen");
assert.equal(restart.marker?.pid, seed.pid);
assert.notEqual(restart.readerPID, seed.pid);
assert.ok(restart.valueMatches && restart.scanEntryMatches && restart.removedStillMissing);
const largestTestedBytes = Math.max(
  ...seed.sizeAttempts.filter((attempt) => !attempt.failedAt).map((attempt) => attempt.bytes),
);
const pass = seed.latency.every((row) => row.failures.length === 0 && row.setMs.p95 < 10);
const result = {
  pass,
  port,
  latency: seed.latency.map(({ bytes, setMs, getMs, failures }) => ({
    bytes,
    setP50: setMs.p50,
    setP95: setMs.p95,
    getP50: getMs.p50,
    getP95: getMs.p95,
    failures: failures.length,
  })),
  scan: [seed.scan.default, seed.scan.limit1000, seed.scan.limit5000].map((scan) => ({
    pageSizes: scan.pages.map((page) => page.count),
    totalMs: scan.totalMs,
  })),
  largestTestedBytes,
  restart,
};
writeFileSync(path.join(dir, "results.json"), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
assert.ok(pass, "storage missed the write latency or correctness gate");
