import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createProjection, timeFormats } from "../../src/projection.ts";
import { replay } from "../../src/store.ts";
import { gradeClaude, gradeOpenAI } from "./grade/a.mjs";
import { gradeHooks } from "./grade/b.mjs";
import { gradeCompaction } from "./grade/c.mjs";
import { gradeChildren } from "./grade/d.mjs";
import { gradeForkRevert } from "./grade/e.mjs";
import { gradeRecallSnapshot } from "./grade/f.mjs";
import { gradeProviders } from "./grade/g.mjs";
import {
  contextPairs,
  finalText,
  gradeCheckpointRows,
  joinClaude,
  joinOpenAI,
  recordChanges,
  turnRows,
} from "./lib/evidence.mjs";
import { replayRun } from "./lib/regrade-run.mjs";

export const beforeMarker = "CEDAR-LANTERN-8421";
export const afterMarker = "MARBLE-KITE-3956";

const blockSha = (snapshot, post) => {
  if (!post) return;
  const project = createProjection(timeFormats("UTC").day);
  const result = project({ entries: [], unitsById: new Map() }, snapshot, post.at);
  const part = result.messages[0]?.content[0];
  if (part?.type === "text")
    return createHash("sha256").update(JSON.stringify(part.text)).digest("hex");
};

function gradeForkSnapshot(read) {
  const log = read("kv-dump");
  const { admission, post, rewound } = read("fork-context");
  const counted = replay(log.counted);
  const answer = finalText(turnRows(read("rows-fork"), admission));
  const fork = {
    expectedSha: blockSha(counted, post),
    blockSha: post?.memorySha,
    expectedRecords: counted.live,
    replayedRecords: replay(log.fork).live,
  };
  let revert;
  if (log.reverted) {
    const current = replay(log.source);
    const anchor = log.source.find(({ kind }) => kind === "reflection").anchor;
    const cut = current.index.pos.get(anchor);
    const expectedRecords = current.live.filter(
      ({ anchor }) => anchor === undefined || (current.index.pos.get(anchor) ?? Infinity) < cut,
    );
    const canonical = ({ id }) => current.aliases.get(id) ?? id;
    const after = new Set(read("rows-revert-after").map(canonical));
    revert = {
      expectedSha: blockSha(replay(expectedRecords), rewound),
      blockSha: rewound?.memorySha,
      expectedRecords,
      records: log.reverted,
      rewindSeq: log.reverted.find(
        ({ kind, seq, to }) => kind === "rewind" && seq >= current.nextSeq && to === anchor,
      )?.seq,
      deletedUnitIds: read("rows-revert-before")
        .map(canonical)
        .filter((id) => !after.has(id)),
    };
  }
  return gradeForkRevert({
    fork,
    revert,
    recall: {
      beforeAnswered: answer.includes(beforeMarker),
      afterAnswered: answer.includes(afterMarker),
    },
  });
}

export function regrade(dir) {
  const read = (name) => JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8"));
  const { sessionID, provider, countedAt, recallStartedAt, switchedAt, load } = read("lt-input");
  const { trace, requests, context, wire, received, deltas } = read("lt-traces");
  const owned = (row) => row.sessionID === sessionID;
  const events = trace.filter(owned);
  const modelRequests = requests.filter(owned);
  const manual = read("rows-manual");
  const checkpoints = new Map(
    [
      ...gradeCheckpointRows(manual, sessionID),
      ...gradeCheckpointRows(read("rows-switch"), sessionID, switchedAt),
    ].map((row) => [row.id, row]),
  );
  const { samples, transcripts } = read("claude-records");
  const changes = recordChanges(events, sessionID);
  const post = context.filter((row) => owned(row) && row.at <= countedAt);
  const throughCount = modelRequests.filter(({ at }) => at <= countedAt);
  const sampleCutoff =
    context.find((row) => owned(row) && row.at > countedAt)?.at ?? recallStartedAt;
  const primaryCalls = new Set(
    throughCount
      .filter(({ kind, model }) => kind === "primary" && model.providerID === provider)
      .map(({ call }) => call),
  );
  const a =
    provider === "claude-agent"
      ? gradeClaude(
          joinClaude({
            samples: samples.filter(({ at }) => at < sampleCutoff),
            changes,
            rows: manual,
            primary: post.filter(({ call }) => primaryCalls.has(call)),
          }),
        )
      : gradeOpenAI(
          joinOpenAI({
            sessionID,
            post,
            requests: throughCount,
            wire,
            received,
            rows: manual.filter(({ time }) => time.created <= countedAt),
            changes,
          }),
        );
  const child = read("child-context");
  return {
    a,
    b: gradeHooks(
      events.filter(({ event }) => event === "hook"),
      load,
    ),
    c: gradeCompaction({
      modelRequests,
      checkpoints: [...checkpoints.values()],
      trace: events,
      wire: wire.filter(owned),
      deltas: deltas.filter(owned),
      deltaCaptureOk: !deltas.some(({ type }) => type === "capture-error"),
      claudeBranches: transcripts.filter(({ compaction }) => compaction),
    }),
    d: gradeChildren({
      requests: child.ids.flatMap((id) => contextPairs(child.pre, child.post, id)),
      offToolNames: child.off?.toolNames,
      offToolsSha: child.off?.toolsSha,
    }),
    e: gradeForkSnapshot(read),
    f: gradeRecallSnapshot(read("rows-recall"), read("recall-context")),
    g: gradeProviders(events),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, dir] = process.argv.slice(2);
  const usage = "Usage: node test/eval/regrade.mjs <LT lane directory> | --run <run directory>";
  if (mode === "--run") {
    assert.ok(dir && process.argv.length === 4, usage);
    const { results, values } = replayRun(dir, regrade);
    for (const { label, status, ...detail } of results) {
      console.log(`${status} ${label}${status === "MATCH" ? "" : ` ${JSON.stringify(detail)}`}`);
    }
    for (const { label, value } of values) console.log(`VALUE ${label} ${JSON.stringify(value)}`);
    const count = (status) => results.filter((r) => r.status === status).length;
    console.log(
      `SUMMARY ${count("MATCH")} match, ${count("DIFF")} diff, ${count("UNAVAILABLE")} unavailable`,
    );
    if (!results.length || results.some(({ status }) => status !== "MATCH")) process.exitCode = 1;
  } else {
    assert.ok(mode && process.argv.length === 3, usage);
    const grades = regrade(mode);
    for (const [key, grade] of Object.entries(grades)) {
      const recorded = JSON.parse(readFileSync(join(mode, `grade-${key}.json`), "utf8"));
      assert.deepEqual(grade, recorded, `Grade ${key} differs from the recorded LT grade`);
    }
    console.log("Offline LT regrade reproduces exactly (a–g)");
  }
}
