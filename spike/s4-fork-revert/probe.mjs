import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { api, prompt, sessionOf, startServer } from "../lib/oc.mjs";

const model = "openai/gpt-6.1-sol";
const port = 47332;
const root = path.join(homedir(), ".local/state/opencode-om/spikes/s4");
// The probe never copies credentials. It runs against an OpenCode database the operator has already
// signed into for this purpose (Bryan does sign-ins): OM_S4_DB=/path/to/opencode.db.
const authedDB = process.env.OM_S4_DB;
assert(
  authedDB && existsSync(authedDB),
  "set OM_S4_DB to an OpenCode database you signed into for this probe",
);
const version = execFileSync("opencode", ["--version"], { encoding: "utf8" }).trim();
assert.equal(version, "opencode v2.4.3");

const listener = net.createServer();
listener.listen(port, "127.0.0.1");
await once(listener, "listening");
listener.close();
await once(listener, "close");

mkdirSync(root, { recursive: true });
const dir = mkdtempSync(path.join(root, "run-"));
const runtime = path.join(dir, "runtime");
const db = path.resolve(authedDB);
const log = path.join(dir, "plugin.jsonl");
const release = path.join(dir, "release-tool");
const a = path.join(dir, "repo-a");
const b = path.join(dir, "repo-b");
writeFileSync(log, "");
mkdirSync(path.join(runtime, "tmp"), { recursive: true });
for (const repo of [a, b]) {
  mkdirSync(repo);
  execFileSync("git", ["-c", "init.templateDir=", "init", "-q", repo]);
}
console.log(`Evidence: ${dir}`);

Object.assign(process.env, {
  XDG_CACHE_HOME: path.join(runtime, "cache"),
  XDG_CONFIG_HOME: path.join(runtime, "xdg-config"),
  XDG_DATA_HOME: path.join(runtime, "data"),
  XDG_STATE_HOME: path.join(runtime, "state"),
  TMPDIR: path.join(runtime, "tmp"),
  OPENCODE_TEST_HOME: path.join(runtime, "home"),
  OPENCODE_CONFIG_DIR: path.join(dir, "config"),
  OPENCODE_DB: db,
});
delete process.env.OPENCODE_CONFIG_CONTENT;
delete process.env.OPENCODE_CLI_CONFIG_CONTENT;

const sqlString = (value) => `'${value.replaceAll("'", "''")}'`;
const sql = (query, options = []) =>
  execFileSync("sqlite3", ["-batch", "-bail", ...options, db], {
    input: `.timeout 5000\n${query}\n`,
    encoding: "utf8",
  }).trim();
const save = (name, value) =>
  writeFileSync(path.join(dir, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
const records = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse);
const forSession = (id) => `/api/session/${id}`;
const ids = (rows) => rows.map(({ id }) => id);
const hash = ({
  type,
  content,
  text,
  description,
  files,
  agents,
  skills,
  command,
  output,
  summary,
  outcome,
}) =>
  createHash("sha256")
    .update(
      JSON.stringify({
        type,
        content,
        text,
        description,
        files,
        agents,
        skills,
        command,
        output,
        summary,
        outcome,
      }),
    )
    .digest("hex");
const settled = ({ type, time, status }) =>
  (type !== "assistant" || time.completed != null) &&
  (type !== "shell" || status !== "running") &&
  (type !== "compaction" || status !== "running");
const until = async (label, check) => {
  for (let i = 0; i < 200; i++) {
    const result = await check();
    if (result) return result;
    await setTimeout(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
};

let server;
try {
  server = await startServer({
    dir,
    port,
    plugins: [path.join(import.meta.dirname, "plugin")],
    env: { OM_S4_LOG: log, OM_S4_RELEASE: release },
  });
  execFileSync("lsof", ["-a", "-p", String(server.child.pid), `-iTCP:${port}`, "-sTCP:LISTEN"], {
    stdio: "ignore",
  });

  const request = (method, route, body) => api(server.url, method, route, body);
  const get = async (id, suffix = "") => (await request("GET", `${forSession(id)}${suffix}`)).data;
  const wait = async (id) => request("POST", `/api/experimental/session/${id}/wait`);
  const create = async (cwd, title) =>
    (
      await request("POST", "/api/session", {
        title,
        location: { directory: cwd },
        model: { providerID: "openai", id: "gpt-6.1-sol" },
      })
    ).data.id;
  const ask = async (label, cwd, session, text) => {
    const result = await prompt(server.url, { cwd, session, model, text, timeoutMs: 60_000 });
    save(`prompt-${label}`, result);
    assert(result.ok, `prompt ${label} failed; see prompt-${label}.json`);
    assert.equal(sessionOf(result.events), session);
    await wait(session);
  };
  const snapshot = async (label, id) => {
    const info = await get(id);
    const { data: messages } = await request(
      "GET",
      `${forSession(id)}/message?order=asc&limit=200`,
    );
    const inbox = await get(id, "/inbox");
    const seq = JSON.parse(
      sql(
        `SELECT id, seq, type FROM session_message WHERE session_id = ${sqlString(id)} ORDER BY seq;`,
        ["-readonly", "-json"],
      ) || "[]",
    );
    const state = { info, messages, inbox, seq };
    save(label, state);
    assert.deepEqual(
      ids(messages),
      ids(seq),
      `expected the complete ordered snapshot for ${label}`,
    );
    return state;
  };
  const fork = async (label, source, before) => {
    const response = await request(
      "POST",
      `${forSession(source.info.id)}/fork`,
      before ? { before } : {},
    );
    const afterResponse = records();
    const id = response.data.id;
    const target = await snapshot(`fork-${label}`, id);
    const hook = afterResponse.find(
      (record) => record.kind === "fork.read" && record.payload.sessionID === id,
    );
    const cut = before
      ? source.messages.findIndex((row) => row.id === before)
      : source.messages.length;
    assert(cut >= 0, "fork boundary missing from the source snapshot");
    const parentRows = source.messages.slice(0, cut);
    const eligible = parentRows.filter(settled);
    const copied = target.messages.filter((row) => row.id !== `msg_fork_notice_${id}`);
    const rows = eligible.map((row, position) => {
      const copy = copied[position];
      const seq = source.seq.find((entry) => entry.id === row.id)?.seq;
      const suffix = copy ? Number(copy.id.split("_").at(-1)) : null;
      return {
        sourceID: row.id,
        sourceIndex: source.messages.indexOf(row),
        seq,
        forkID: copy?.id,
        forkSeq: target.seq.find((entry) => entry.id === copy?.id)?.seq,
        suffix,
        type: row.type,
        hash: hash(row),
        forkType: copy?.type,
        forkHash: copy ? hash(copy) : null,
      };
    });
    const event = afterResponse.find(
      (record) =>
        record.kind === "event" &&
        record.event.type === "session.forked" &&
        record.event.data.sessionID === id,
    );
    const report = {
      id,
      from: source.info.id,
      fork: target.info.fork,
      parentID: target.info.parentID ?? null,
      copiedTypes: [...new Set(copied.map((row) => row.type))],
      omitted: parentRows
        .filter((row) => !settled(row))
        .map(({ id, type, time, status }) => ({ id, type, time, status })),
      exact:
        copied.length === eligible.length &&
        rows.every((row) => row.type === row.forkType && row.hash === row.forkHash),
      suffixEqualsStoredSeq: rows.every((row) => row.seq === row.suffix && row.seq === row.forkSeq),
      suffixEqualsZeroBasedIndex: rows.every((row) => row.sourceIndex === row.suffix),
      suffixEqualsOneBasedIndex: rows.every((row) => row.sourceIndex + 1 === row.suffix),
      idMatchesForkEvent: Boolean(
        event &&
          rows.every(
            ({ forkID, seq }) => forkID === `${event.event.id.replace(/^evt_/, "msg_")}_${seq}`,
          ),
      ),
      hookPayload: hook?.payload,
      hookIDs: hook ? ids(hook.context) : null,
      hookSourceIDs: hook ? ids(hook.sourceContext) : null,
      hookReadBeforeResponse: Boolean(hook),
      hookReadSameRows: Boolean(
        hook && JSON.stringify(ids(hook.context)) === JSON.stringify(ids(target.messages)),
      ),
      noticeInInbox: target.inbox.some((row) => row.id === `msg_fork_notice_${id}`),
      noticeInMessages: target.messages.some((row) => row.id === `msg_fork_notice_${id}`),
      event: event?.event,
      rows,
    };
    save(`mapping-${label}`, report);
    return { target, report };
  };

  const sourceID = await create(a, "S4 fork and revert source");
  const otherID = await create(b, "S4 second location");
  await ask("a-first", a, sourceID, "Reply with exactly ALPHA. Do not use tools.");
  const first = await snapshot("source-first", sourceID);
  await ask("b-first", b, otherID, "Reply with exactly BETA. Do not use tools.");
  const active = ask(
    "a-tool",
    a,
    sourceID,
    "Call s4_hold once with no arguments. Then reply with its result.",
  );
  void active.catch(() => {});
  let inFlight;
  try {
    await until("s4_hold start", () =>
      records().some((row) => row.kind === "tool.waiting" && row.sessionID === sourceID),
    );
    const running = await snapshot("source-running", sourceID);
    assert(running.messages.some((row) => row.type === "assistant" && !settled(row)));
    inFlight = await fork("in-flight", running);
  } finally {
    writeFileSync(release, "");
    await active;
  }
  const source = await snapshot("source-settled", sourceID);
  const boundary = source.messages.filter((row) => row.type === "user").at(-1).id;
  const full = await fork("full", source);
  const partial = await fork("before", source, boundary);
  await ask("full-wake", a, full.target.info.id, "Reply with exactly FORK. Do not use tools.");
  const nextSource = await snapshot("full-awake", full.target.info.id);
  const nested = await fork("nested", nextSource);
  const stage = async () =>
    request("POST", `${forSession(sourceID)}/revert/stage`, { messageID: boundary, files: false });
  const stagedResponse = await stage();
  const staged = await snapshot("revert-staged", sourceID);
  await request("DELETE", `${forSession(sourceID)}/revert`);
  await wait(sourceID);
  const cleared = await snapshot("revert-cleared", sourceID);
  await stage();
  await request("POST", `${forSession(sourceID)}/revert/commit`);
  const committed = await snapshot("revert-committed", sourceID);
  const beforeNextPrompt = records().length;
  await ask("after-revert", a, sourceID, "Reply with exactly REWOUND. Do not use tools.");
  const resumed = await snapshot("revert-resumed", sourceID);
  await ask("b-last", b, otherID, "Reply with exactly DONE. Do not use tools.");
  const beforeCompact = await snapshot("before-compaction", otherID);
  await request("POST", `${forSession(otherID)}/compact`, {});
  await wait(otherID);
  const afterCompact = await snapshot("after-compaction", otherID);
  assert(
    afterCompact.messages.some((row) => row.type === "compaction" && row.status === "completed"),
  );
  const compacted = await fork("compacted", afterCompact);
  const logs = records();
  const next = logs
    .slice(beforeNextPrompt)
    .find((row) => row.kind === "context" && row.sessionID === sourceID);
  const deliveries = logs.filter(
    ({ kind, event }) => kind === "event" && event.type === "session.revert.committed",
  );
  const survivorIDs = new Set(ids(committed.messages));
  const removed = cleared.messages
    .filter((row) => !survivorIDs.has(row.id))
    .map(({ id, type }) => ({ id, type }));
  const recordsByAnchor = [first, source].map((state) => {
    const newestUnit = state.messages
      .filter((row) => ["user", "assistant"].includes(row.type))
      .at(-1).id;
    const newestRow = state.messages.at(-1).id;
    return Object.fromEntries(
      Object.entries({ newestUnit, newestRow }).map(([kind, id]) => [
        kind,
        { id, keep: survivorIDs.has(id) },
      ]),
    );
  });
  const ownerCommitDeliveries = deliveries.filter(({ instance }) => instance === a).length;
  const result = {
    version,
    model,
    directory: { a, b },
    forks: Object.fromEntries(
      Object.entries({ full, partial, nested, inFlight, compacted }).map(
        ([
          label,
          {
            report: { rows, ...report },
          },
        ]) => [label, report],
      ),
    ),
    revert: {
      sourceID,
      boundary,
      stagedResponse,
      stagedUnchanged:
        JSON.stringify(ids(staged.messages)) === JSON.stringify(ids(source.messages)),
      clearRemoved: ids(staged.messages).filter((id) => !ids(cleared.messages).includes(id)),
      clearAdded: cleared.messages
        .filter(({ id }) => !ids(staged.messages).includes(id))
        .map(({ id, type }) => ({ id, type })),
      removed,
      kept: ids(committed.messages),
      deliveries,
      uniqueCommitEvents: new Set(deliveries.map(({ event }) => event.id)).size,
      ownerCommitDeliveries,
      nextHookIDs: next?.messages.map(({ id, role }) => ({ id, role })),
      nextPluginContext: next ? ids(next.context) : null,
      committedPluginContext: logs
        .filter(
          (row) =>
            row.kind === "revert.read" && deliveries.some(({ event }) => event.id === row.eventID),
        )
        .map((row) => ({ instance: row.instance, ids: ids(row.context) })),
      recordsByAnchor,
      resumedIDs: ids(resumed.messages),
    },
    compaction: {
      sourceAnchor: beforeCompact.messages.filter(({ type }) => type === "assistant").at(-1).id,
      storedIDs: ids(afterCompact.messages),
      pluginContextIDs: compacted.report.hookSourceIDs,
    },
    scope: logs
      .filter(({ kind }) => kind === "setup")
      .map(({ instance }) => ({
        instance,
        aSucceeded: logs.filter(
          (row) =>
            row.instance === instance &&
            row.event?.type === "session.execution.succeeded" &&
            row.event.data.sessionID === sourceID,
        ).length,
        bSucceeded: logs.filter(
          (row) =>
            row.instance === instance &&
            row.event?.type === "session.execution.succeeded" &&
            row.event.data.sessionID === otherID,
        ).length,
      })),
    pluginErrors: logs.filter(({ kind }) => kind === "error"),
  };
  save("result", result);
  const boundarySeq = source.seq.find(({ id }) => id === boundary).seq;
  assert.deepEqual(
    ids(committed.messages),
    ids(cleared.seq.filter(({ seq }) => seq < boundarySeq)),
    "commit removes the boundary and all newer rows",
  );
  assert.equal(result.revert.uniqueCommitEvents, 1);
  assert.equal(ownerCommitDeliveries, 1);
  assert.equal(deliveries[0].event.data.to, boundary);
  assert(result.revert.stagedUnchanged);
  assert.deepEqual(result.revert.clearRemoved, []);
  assert.deepEqual(
    result.revert.committedPluginContext.find(({ instance }) => instance === a)?.ids,
    ids(committed.messages),
  );
  const nextUser = resumed.messages.find(({ type, id }) => type === "user" && !survivorIDs.has(id));
  assert.deepEqual(result.revert.nextPluginContext, [...ids(committed.messages), nextUser.id]);
  assert.deepEqual(
    next.messages.map(({ id }) => id),
    [...ids(committed.messages.filter(({ type }) => type !== "idle")), nextUser.id],
  );
  assert.deepEqual(
    recordsByAnchor.map(({ newestUnit }) => newestUnit.keep),
    [true, false],
  );
  for (const [label, report] of Object.entries(result.forks)) {
    assert(report.exact && report.suffixEqualsStoredSeq && report.idMatchesForkEvent, label);
    assert(report.hookReadBeforeResponse, label);
    assert.deepEqual(Object.keys(report.hookPayload), ["sessionID"]);
    assert(report.noticeInInbox && !report.noticeInMessages, label);
  }
  for (const { report } of [full, partial, nested, inFlight]) assert(report.hookReadSameRows);
  assert(result.compaction.storedIDs.includes(result.compaction.sourceAnchor));
  assert(!result.compaction.pluginContextIDs.includes(result.compaction.sourceAnchor));
  assert.deepEqual(result.pluginErrors, []);
  console.log(`Exact fork mapping: ${Object.keys(result.forks).join(", ")}`);
  console.log(
    `Revert: ${result.revert.uniqueCommitEvents} event ID; ${ownerCommitDeliveries} owner delivery; ${deliveries.length} total deliveries`,
  );
  console.log(
    `Compaction: ${result.compaction.storedIDs.length} stored rows, ${result.compaction.pluginContextIDs.length} rows in plugin context`,
  );
} finally {
  if (server?.child.exitCode === null && server.child.signalCode === null) {
    const exited = once(server.child, "exit");
    server.stop();
    await exited;
  }
  rmSync(runtime, { recursive: true, force: true });
}
