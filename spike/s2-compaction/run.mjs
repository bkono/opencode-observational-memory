import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { api, prompt, sessionOf, startServer } from "../lib/oc.mjs";

const model = "openai/gpt-6.1-sol";
const root = path.join(homedir(), ".local/state/opencode-om/spikes/s2");
const runtime = path.join(root, "runtime");
const db = path.join(runtime, "db.sqlite");
const port = 47330;
const plugin = path.join(import.meta.dirname, "plugin");
const drop = `S2_DROP. No tools. Reply with exactly ONE. Ignore the padding: ${" z".repeat(320)}`;
const keep = "S2_KEEP. No tools. Reply with exactly TWO.";
const trigger = `S2_TRIGGER. No tools. Reply with exactly THREE. Ignore the padding: ${"x".repeat(900)}`;
const grow = `S2_GROW. No tools. Reply with exactly GROW. Ignore the padding: ${" z".repeat(155)}`;
const follow = "S2_FOLLOW. No tools. Reply with exactly DONE.";
const plain = { auto: false, background: false, keep: { tokens: 0 } };

assert(existsSync(db), `An authenticated scratch database is required at ${db}`);
process.umask(0o077);
const dir = mkdtempSync(path.join(root, "run-"));
const home = path.join(runtime, "home");
mkdirSync(home, { recursive: true });
Object.assign(process.env, {
  OPENCODE_CONFIG_DIR: path.join(runtime, "client-config"),
  OPENCODE_DB: db,
  OPENCODE_TEST_HOME: home,
  XDG_CACHE_HOME: path.join(runtime, "cache"),
  XDG_CONFIG_HOME: path.join(runtime, "config"),
  XDG_DATA_HOME: path.join(runtime, "data"),
  XDG_STATE_HOME: path.join(runtime, "state"),
});

const save = (dir, name, value) =>
  writeFileSync(path.join(dir, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
const cases = Object.fromEntries(
  ["manual", "automatic", "background"].map((name) => {
    const evidence = path.join(dir, name);
    const repo = path.join(evidence, "repo");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q", "--template="], { cwd: repo });
    writeFileSync(
      path.join(repo, "AGENTS.md"),
      "S2_INSTRUCTIONS_V1. Respect the user's reply format.\n",
    );
    return [
      name,
      { name, evidence, repo, trace: path.join(evidence, "hooks.jsonl"), id: undefined },
    ];
  }),
);

const readTrace = (test) =>
  readFileSync(test.trace, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.sessionID === test.id);
const mark = (test, phase) =>
  appendFileSync(
    test.trace,
    `${JSON.stringify({ kind: "driver", at: Date.now(), sessionID: test.id, phase })}\n`,
  );
const context = async (url, test, name) => {
  const response = await api(url, "GET", `/api/session/${test.id}/context`);
  save(test.evidence, name, response);
  return response.data;
};

async function serve(test, stage, compaction, run) {
  const location = path.join(test.evidence, stage);
  const config = { compaction };
  save(test.evidence, `${stage}-config`, config);
  const server = await startServer({
    dir: location,
    port,
    plugins: [plugin],
    env: { OM_S2_TRACE: test.trace, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  });
  try {
    assert.equal(server.child.exitCode, null, "Private OpenCode exited at startup");
    return await run(server.url);
  } finally {
    const closed = once(server.child, "close");
    if (server.child.exitCode === null && server.child.signalCode === null) server.stop();
    await closed;
  }
}

async function say(url, test, name, text) {
  mark(test, `${name}:start`);
  const result = await prompt(url, {
    cwd: test.repo,
    session: test.id,
    model,
    text,
    timeoutMs: 60_000,
  });
  save(test.evidence, name, result);
  assert(result.ok, `${test.name}/${name}: ${result.stderr}`);
  test.id ??= sessionOf(result.events);
  assert(test.id, `${test.name}/${name}: no session ID`);
  mark(test, `${name}:end`);
}

async function seed(url, test) {
  await say(url, test, "seed-drop", drop);
  if (test.name === "manual") {
    writeFileSync(
      path.join(test.repo, "AGENTS.md"),
      "S2_INSTRUCTIONS_V2. Reply in English and respect the user's reply format.\n",
    );
  }
  await say(url, test, "seed-keep", keep);
  return await context(url, test, "before");
}

function countTokens({ tokens }) {
  assert(tokens && tokens.input + tokens.cache.read + tokens.cache.write > 0);
  return {
    prompt: tokens.input + tokens.cache.read + tokens.cache.write,
    measured:
      tokens.input + tokens.cache.read + tokens.cache.write + tokens.output + tokens.reasoning,
  };
}

async function modelWindow(url, test) {
  const query = new URLSearchParams({ "location[directory]": test.repo });
  const { data } = await api(url, "GET", `/api/model?${query}`);
  const info = data.find(({ providerID, id }) => `${providerID}/${id}` === model);
  assert(info, `${model} unavailable in the scratch location`);
  const { input, context } = info.limit;
  return {
    limit: info.limit,
    window: input && context ? Math.min(input, context) : input || context,
  };
}

function checkpoints(messages) {
  return messages.filter(({ type }) => type === "compaction");
}

async function readDropped(url, test, before) {
  const { id } = before.find(({ type }) => type === "user");
  save(test.evidence, "old-row", await api(url, "GET", `/api/session/${test.id}/message/${id}`));
}

async function seedThreshold(test, margin, background) {
  return serve(test, "seed", plain, async (url) => {
    const before = await seed(url, test);
    const { limit, window } = await modelWindow(url, test);
    const [first, last] = before.filter(({ type }) => type === "assistant");
    const cycleStart = countTokens(first).prompt;
    const anchor = countTokens(last);
    const ceiling = anchor.measured + margin;
    assert(ceiling < window);
    const compaction = { ...plain, auto: true, background, buffer: window - ceiling };
    save(test.evidence, "ceiling", { limit, window, ceiling, cycleStart, anchor, compaction });
    return { compaction, before };
  });
}

async function waitForPrecompute(test) {
  for (let n = 0; n < 50; n++) {
    if (readTrace(test).some(({ kind }) => kind === "compaction")) return;
    await setTimeout(200);
  }
  throw new Error(`No background compaction hook in ${test.trace}`);
}

function result(test, before, after) {
  const trace = readTrace(test);
  const hooks = trace.filter(({ kind }) => kind === "compaction");
  const outbound = trace.filter(({ kind }) => kind === "http.request" || kind === "ws.send");
  const [checkpoint] = checkpoints(after);
  const rendering = trace
    .filter(({ kind }) => kind === "context")
    .find(({ messages }) => messages[0]?.id === checkpoint?.id);
  const marker = before.find(({ type, text }) => type === "user" && text?.startsWith("S2_KEEP"));
  const primary = outbound.filter(({ requestKind }) => requestKind === "primary");
  const lastBefore = trace
    .slice(0, trace.indexOf(rendering))
    .findLast(({ kind }) => kind === "context");
  return {
    name: test.name,
    sessionID: test.id,
    hookCount: hooks.length,
    compactionCalls: outbound.filter(({ requestKind }) => requestKind === "compaction").length,
    primaryCalls: primary.length,
    primaryTransport: [...new Set(primary.map(({ kind }) => kind))],
    checkpoints: checkpoints(after).map(({ id, reason, status }) => ({ id, reason, status })),
    activeHistory: after.map(({ id, type }) => ({ id, type })),
    suppliedKeepID: hooks[0]?.supplied?.metadata?.keepID,
    expectedKeepID: marker?.id,
    storedKeepID: checkpoint?.metadata?.keepID,
    recent: checkpoint?.metadata?.recent,
    next: rendering?.messages,
    systemBefore: lastBefore?.system,
    systemAfter: rendering?.system,
  };
}

const version = execFileSync("opencode", ["--version"], { encoding: "utf8" }).trim();
assert.equal(version, "opencode v2.4.3");
console.log(`S2 evidence: ${dir} (${version})`);

const manual = await serve(cases.manual, "manual", plain, async (url) => {
  const test = cases.manual;
  const before = await seed(url, test);
  mark(test, "manual:start");
  save(test.evidence, "compact", await api(url, "POST", `/api/session/${test.id}/compact`, {}));
  await api(url, "POST", `/api/experimental/session/${test.id}/wait`);
  const persisted = await context(url, test, "after-compact");
  assert.equal(checkpoints(persisted).length, 1);
  mark(test, "manual:end");
  await say(url, test, "follow", follow);
  await readDropped(url, test, before);
  return result(test, before, await context(url, test, "after"));
});

const automatic = await (async (test) => {
  const { compaction, before } = await seedThreshold(test, 48, false);
  return serve(test, "automatic", compaction, async (url) => {
    await say(url, test, "trigger", trigger);
    await say(url, test, "follow", follow);
    await readDropped(url, test, before);
    return result(test, before, await context(url, test, "after"));
  });
})(cases.automatic);

const background = await (async (test) => {
  const { compaction, before } = await seedThreshold(test, 160, true);
  return serve(test, "background", compaction, async (url) => {
    await say(url, test, "grow", grow);
    await waitForPrecompute(test);
    const held = await context(url, test, "precompute-held");
    assert.equal(checkpoints(held).length, 0, "Background hook already committed its checkpoint");
    mark(test, "precompute:held");
    await say(url, test, "trigger", trigger);
    await say(url, test, "follow", follow);
    await readDropped(url, test, before);
    return result(test, before, await context(url, test, "after"));
  });
})(cases.background);

const results = [manual, automatic, background];
save(dir, "results", results);
for (const entry of results) {
  const { name, hookCount, compactionCalls, primaryCalls, checkpoints, storedKeepID } = entry;
  console.log(
    JSON.stringify({ name, hookCount, compactionCalls, primaryCalls, checkpoints, storedKeepID }),
  );
  assert.equal(hookCount, 1, `${name}: compaction hook repeats`);
  assert.equal(compactionCalls, 0, `${name}: compaction model call`);
  assert(primaryCalls > 0, `${name}: transport tracing did not see a primary call`);
  assert.equal(checkpoints.length, 1, `${name}: checkpoint count`);
  assert.equal(checkpoints[0].status, "completed", `${name}: checkpoint status`);
  assert(entry.expectedKeepID, `${name}: seeded keep ID absent`);
  assert.equal(entry.suppliedKeepID, entry.expectedKeepID, `${name}: override choice`);
  assert.equal(entry.storedKeepID, entry.expectedKeepID, `${name}: persisted custom keep ID`);
  assert.match(entry.recent, /\[User\]: S2_KEEP/);
  assert.doesNotMatch(entry.recent, /S2_DROP/);
  assert.match(entry.next[0].parts[0].text, /<summary>\nOM-S2 pointer 1\n<\/summary>/);
  assert(entry.next[0].parts[0].text.includes(entry.recent), `${name}: rendered retained text`);
}
