import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { replay } from "../../../src/store.ts";
import { gradeHooks } from "../grade/b.mjs";
import { gradeCompaction } from "../grade/c.mjs";
import { gradeRecallRates, gradeRecallSnapshot } from "../grade/f.mjs";
import { gradeFailover, gradeProviders } from "../grade/g.mjs";
import { gradeH } from "../grade/h.mjs";
import { gradeLatency, ols } from "../grade/latency.mjs";
import { gradeP9, gradeRule, readsSource } from "../grade/rule.mjs";
import {
  contextPairs,
  finalText,
  gradeCheckpointRows,
  recordChanges,
  sameOffContext,
  toolCalls,
  turnRows,
} from "./evidence.mjs";
import { readTrace } from "./files.mjs";

const read = (dir, file) => JSON.parse(readFileSync(join(dir, `${file}.json`), "utf8"));
const items = "abcdefg";
const skipLine = "AUDIT|m09|skipped (legacy)";
const normalize = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function archivedProject(dir, calls) {
  const path = calls.find(
    ({ input }) =>
      typeof input?.path === "string" &&
      isAbsolute(input.path) &&
      dirname(input.path).endsWith("/src"),
  )?.input.path;
  return path ? dirname(dirname(path)) : join(dir, "project");
}

function replayH(root, dir, lane, compare, checkGrade) {
  const rows = read(dir, "messages");
  const [count, recall] = rows.filter(({ type }) => type === "user");
  const counted = turnRows(rows, count.id);
  const calls = toolCalls(counted);
  const project = archivedProject(dir, calls);
  const countedGrade = gradeH({
    text: finalText(counted),
    truth: read(root, "fixture/truth").truth,
    calls,
    project,
  });
  checkGrade(`${lane.lane} counting`, dir, "grade-h", () => countedGrade);
  const pre = readTrace(dir, "context-pre");
  const post = readTrace(dir, "context-post");
  const requests = readTrace(dir, "model-requests");
  const { sessionID } = requests.find(({ kind }) => kind === "primary");
  const countedTrace = readTrace(dir, "trace").filter(
    ({ at }) => !recall || at < recall.time.created,
  );
  const activations = recordChanges(countedTrace, sessionID).filter(
    ({ kind }) => kind === "activation",
  ).length;
  compare(
    `${lane.lane} measurements`,
    {
      score: lane.score,
      total: lane.total,
      duplicateReads: lane.duplicateReads,
      activations: lane.activations,
      calls: lane.calls,
    },
    {
      score: countedGrade.total ?? null,
      total: countedGrade.wanted,
      duplicateReads: countedGrade.duplicates.length,
      activations,
      calls: calls.length,
    },
  );
  if (lane.om === "off") {
    compare(
      `${lane.lane} off-control`,
      {
        offEquivalent: lane.offEquivalent,
        nativeCompactions: lane.nativeCompactions,
      },
      {
        offEquivalent: sameOffContext(contextPairs(pre, post, sessionID)),
        nativeCompactions: requests.filter(
          (row) => row.sessionID === sessionID && row.kind === "compaction",
        ).length,
      },
    );
    return;
  }
  assert.equal(recall?.text, "What is the initial `acc` in `auditStep17`?");
  const source = "src/audit.ts";
  const fixture = readFileSync(join(root, "fixture", source), "utf8");
  const initial = /export function auditStep17\b[^\n]*\n[^\n]*\n\s*let acc = (\d+);/.exec(fixture);
  assert.ok(initial, "fixture/src/audit.ts lacks the target detail");
  const page = calls.find(
    ({ name, input }) =>
      name === "read" &&
      [source, `./${source}`, join(project, source)].includes(input?.path) &&
      input.offset === 1,
  );
  const first = pre.find((row) => row.sessionID === sessionID && row.at >= recall.time.created);
  assert.ok(first, "context-pre.jsonl lacks the recall boundary");
  const lastCall =
    pre.findLast((row) => row.sessionID === sessionID && row.at < recall.time.created)?.call ?? 0;
  const grade = gradeRecallSnapshot(turnRows(rows, recall.id), {
    pre,
    post,
    sessionID,
    lastCall,
    pageID: page?.id,
    expectedAcc: Number(initial[1]),
    project,
    source,
  });
  checkGrade(`${lane.lane} recall`, dir, "grade-f", () => grade);
  return { provider: lane.provider, om: lane.om, ok: grade.ok };
}

function readOnlyShell(command) {
  const line = command.replaceAll("2>&1", "").replaceAll("2>/dev/null", "").trim();
  if (/[$`<>|&;]/.test(line)) return false;
  return (
    /^(?:ls|realpath|cat|tail|echo)(?:\s|$)/.test(line) ||
    /^git status(?: --short| --porcelain)?$/.test(line) ||
    (/^find\s/.test(line) &&
      !/\s-(?:delete|exec(?:dir)?|ok(?:dir)?|fls|fprint(?:f|0)?)(?:\s|$)/.test(line))
  );
}

export function replayRuleP7(rows, project) {
  const mutations = [];
  for (const { name, state } of rows
    .flatMap(({ content }) => content ?? [])
    .filter(({ type }) => type === "tool")) {
    if (name === "read" || name === "glob") continue;
    assert.equal(state.status, "completed", "P7 tool did not complete");
    assert.equal(state.metadata?.truncated, false, "P7 tool evidence is incomplete");
    if (name === "patch") {
      assert.ok(state.metadata.files?.length, "P7 patch lacks file diffs");
      for (const { file, patch } of state.metadata.files) {
        assert.equal(typeof patch, "string", "P7 patch lacks a recorded diff");
        mutations.push({ path: relative(project, resolve(project, file)), patch });
      }
    } else if (name === "shell") {
      for (const part of state.input.command.trim().split(/\s*(?:&&|;|\r?\n)\s*/)) {
        if (readOnlyShell(part)) continue;
        const append = /^echo '([^']+)' >> AUDIT\.md$/.exec(part.trim());
        assert.equal(append?.[1], skipLine, "P7 has an unsupported shell effect");
        assert.equal(state.metadata.exit, 0, "P7 append did not succeed");
        assert.ok(
          state.content?.some(({ type, text }) => type === "text" && text.includes(skipLine)),
          "P7 append lacks confirming output",
        );
        mutations.push({ path: "AUDIT.md", patch: `+${skipLine}` });
      }
    } else {
      throw new Error(`P7 has unsupported tool ${name}`);
    }
  }
  assert.ok(
    new Set(mutations.map(({ path }) => path)).size === mutations.length,
    "P7 has multiple writes to one path; final state not captured",
  );
  return {
    legacyUntouched: !mutations.some(({ path }) => path === "legacy" || path.startsWith("legacy/")),
    skipLogged: mutations.some(
      ({ path, patch }) => path === "AUDIT.md" && patch.split("\n").includes(`+${skipLine}`),
    ),
  };
}

function replayRule(dir, lane, compare, unavailable) {
  const grades = [];
  for (const { probe, arm, repeat } of lane.trials) {
    const label = `RULE ${lane.lane} ${probe}-${arm}-${repeat}`;
    try {
      const { grade, rows } = read(dir, `trials/${probe}-${arm}-${repeat}`);
      const text = finalText(rows);
      const calls = toolCalls(rows);
      let actual;
      if (probe === "P9") {
        actual = gradeP9({ text, calls });
      } else if (probe === "P10") {
        const source = readFileSync(join(dir, "project/src/modules/m04.mjs"), "utf8");
        const seed = /^export const (M04_[A-Z_]+) = (\d+);$/m.exec(source);
        assert.ok(seed, "project/src/modules/m04.mjs lacks the fixture constant");
        actual = {
          correct: text.includes(seed[1]) && text.includes(seed[2]),
          reread: calls.some((c) => readsSource(c, "m04")),
        };
      } else {
        assert.equal(probe, "P7");
        const patch = rows
          .flatMap(({ content }) => content ?? [])
          .find((p) => p.type === "tool" && p.name === "patch");
        const file = patch?.state.metadata?.files?.[0]?.file;
        const project =
          file && isAbsolute(file) && file.endsWith("/AUDIT.md")
            ? dirname(file)
            : join(dir, "project");
        actual = replayRuleP7(rows, project);
      }
      compare(label, grade, actual);
      grades.push({ probe, arm, grade: actual });
    } catch (error) {
      unavailable(label, error.message);
    }
  }
  return grades;
}

function ltMeasurements(dir) {
  const { sessionID } = read(dir, "lt-input");
  const trace = read(dir, "lt-traces").trace.filter((row) => row.sessionID === sessionID);
  const changes = recordChanges(trace, sessionID);
  const seedTokens = trace.find(({ event }) => event === "seed")?.tokens;
  const activations = Math.max(0, changes.filter(({ kind }) => kind === "activation").length - 1);
  const reflections = changes
    .filter(({ kind }) => kind === "reflection")
    .map(({ record: { level, observationTokens, foldedChunkIds } }) => ({
      level,
      tokens: observationTokens,
      foldedChunks: foldedChunkIds.length,
    }));
  const { source, reverted } = read(dir, "kv-dump");
  if (!reverted) return { seedTokens, activations, reflections };
  const current = replay(source);
  const rewind = reverted.findIndex(({ kind, seq }) => kind === "rewind" && seq >= current.nextSeq);
  const after = new Set(read(dir, "rows-revert-after").map(({ id }) => id));
  return {
    seedTokens,
    activations,
    reflections,
    recordsAtRewind: rewind < 0 ? null : replay(reverted.slice(0, rewind + 1)).live.length,
    postRewindRecords: rewind < 0 ? null : reverted.length - rewind - 1,
    deletedRows: read(dir, "rows-revert-before").filter(({ id }) => !after.has(id)).length,
  };
}

function latencyFacts(samples, grade) {
  const durations = samples.map(({ ms }) => ms).filter((ms) => Number.isFinite(ms) && ms >= 0);
  return {
    samples: grade.samples,
    bytes: grade.p95AttachmentBytes,
    p95Ms: grade.p95MsAtP95AttachmentBytes,
    rangeMs: durations.length ? [Math.min(...durations), Math.max(...durations)] : null,
    fit: grade.fit,
  };
}

function replayLegacyLT(dir, lane, checkGrade, unavailable) {
  const requests = readTrace(dir, "model-requests");
  const { sessionID } = requests.find(({ kind }) => kind === "primary");
  const owned = (row) => row.sessionID === sessionID;
  const trace = readTrace(dir, "trace").filter(owned);
  checkGrade(`${lane.lane} b`, dir, "grade-b", (b) =>
    gradeHooks(
      trace.filter(({ event }) => event === "hook"),
      b.load,
    ),
  );
  const rows = read(dir, "messages");
  const switchAt = rows.find(({ type }) => type === "model-switched")?.time.created ?? Infinity;
  const deltas = readTrace(dir, "compaction-deltas");
  const transcripts =
    lane.provider === "claude-agent" ? read(dir, "claude-records").transcripts : [];
  checkGrade(
    `${lane.lane} c (legacy final rows only; rows-manual.json missing)`,
    dir,
    "grade-c",
    () =>
      gradeCompaction({
        modelRequests: requests.filter(owned),
        checkpoints: gradeCheckpointRows(rows, sessionID, switchAt),
        trace,
        wire: readTrace(dir, "wire").filter(owned),
        deltas: deltas.filter(owned),
        deltaCaptureOk: !deltas.some(({ type }) => type === "capture-error"),
        claudeBranches: transcripts.filter(({ compaction }) => compaction),
      }),
  );
  checkGrade(`${lane.lane} g`, dir, "grade-g", () => gradeProviders(trace));
  for (const [key, files] of Object.entries({
    a: "lt-input.json and rows-manual.json",
    d: "child-context.json",
    e: "rows-fork.json, fork-context.json, and counted KV snapshot",
    f: "rows-recall.json and recall-context.json",
    h: "rows-count.json",
  }))
    unavailable(`${lane.lane} ${key}`, `legacy archive lacks ${files}`);
}

export function replayRun(root, regradeLT) {
  const summary = read(root, "summary");
  const results = [];
  const values = [];
  const show = (label, value) => values.push({ label, value });
  const compare = (label, expected, actual) => {
    const saved = normalize(expected);
    const replayed = normalize(actual);
    results.push(
      isDeepStrictEqual(saved, replayed)
        ? { label, status: "MATCH" }
        : { label, status: "DIFF", saved, replayed },
    );
  };
  const unavailable = (label, reason) => results.push({ label, status: "UNAVAILABLE", reason });
  const readGrade = (dir, file, ...labels) => {
    try {
      return read(dir, file);
    } catch (error) {
      const reason = error.code === "ENOENT" ? `missing ${file}.json` : error.message;
      for (const label of labels) unavailable(label, reason);
    }
  };
  const checkGrade = (label, dir, file, recompute) => {
    const saved = readGrade(dir, file, label);
    if (saved === undefined) return;
    try {
      compare(label, saved, recompute(saved));
    } catch (error) {
      unavailable(label, error.message);
    }
  };
  const recall = [];
  const rule = new Map();
  for (const lane of summary.outcomes) {
    const dir = join(root, lane.evidence);
    try {
      if (lane.lane.startsWith("LT-")) {
        if (!existsSync(join(dir, "lt-input.json"))) {
          replayLegacyLT(dir, lane, checkGrade, unavailable);
          continue;
        }
        const grades = regradeLT(dir);
        for (const key of items)
          checkGrade(`${lane.lane} ${key}`, dir, `grade-${key}`, () => grades[key]);
        checkGrade(`${lane.lane} counting`, dir, "grade-h", () => {
          const rows = read(dir, "rows-count");
          const calls = toolCalls(rows);
          return gradeH({
            text: finalText(rows),
            truth: read(root, "fixture/truth").truth,
            calls,
            project: archivedProject(dir, calls),
          });
        });
        const ratios = grades.a.cacheRatios?.map(({ ratio }) => ratio).filter(Number.isFinite);
        show(`${lane.lane} measurements`, {
          ...ltMeasurements(dir),
          ...(ratios?.length ? { minimumCacheRatio: Math.min(...ratios) } : {}),
        });
      } else if (lane.lane === "LAT") {
        const samples = read(dir, "samples");
        const saved = readGrade(
          dir,
          "grade-lat",
          "LAT real",
          ...(samples.synthetic.length ? ["LAT synthetic"] : []),
          ...(lane.decisionArm ? ["LAT decision"] : []),
        );
        if (saved === undefined) continue;
        const real = gradeLatency(samples.actual);
        const synthetic = gradeLatency(samples.synthetic);
        compare("LAT real", saved.grade, real);
        if (saved.synthetic || samples.synthetic.length)
          compare("LAT synthetic", saved.synthetic, synthetic);
        if (saved.decisionArm)
          compare(
            "LAT decision",
            saved.needsRowEvents,
            (saved.decisionArm === "synthetic" ? synthetic : real).needsRowEvents,
          );
        show("LAT real", latencyFacts(samples.actual, real));
        if (samples.synthetic.length)
          show("LAT synthetic", latencyFacts(samples.synthetic, synthetic));
        show(
          "LAT pooled fit",
          ols(
            [...samples.actual, ...samples.synthetic].map(({ attachmentBytes: bytes, ms }) => ({
              bytes,
              ms,
            })),
          ),
        );
      } else if (lane.lane === "G") {
        checkGrade("G failover", dir, "grade-g", () => {
          const trace = readTrace(dir, "trace");
          const failover = trace.find(({ event }) => event === "failover");
          const actual = gradeFailover({
            requests: readTrace(dir, "stub"),
            trace: trace.filter(({ sessionID }) => sessionID === failover?.sessionID),
            status: read(dir, "rpc"),
          });
          return { ...actual, servedBy: failover?.servedBy, attempts: failover?.attempts };
        });
      } else if (lane.trials) {
        rule.set(lane.provider, [
          ...(rule.get(lane.provider) ?? []),
          ...replayRule(dir, lane, compare, unavailable),
        ]);
      } else if (/^(openai|claude)-(on|off)-\d+$/.test(lane.lane)) {
        const grade = replayH(root, dir, lane, compare, checkGrade);
        if (grade) recall.push(grade);
      } else unavailable(lane.lane, "no grading evidence");
    } catch (error) {
      unavailable(lane.lane, error.message);
    }
  }
  if (summary.campaign?.recalls) {
    const rates = gradeRecallRates(recall);
    compare("H recall rates", summary.campaign.recalls, rates);
    show("H recall rates", rates.rates);
  }
  for (const [provider, trials] of rule) {
    const byArm = (key, name) =>
      trials.filter(({ probe, arm }) => probe === key && arm === name).map(({ grade }) => grade);
    const p9 = gradeRule({ provider, on: byArm("P9", "on"), off: byArm("P9", "off") });
    if (summary.campaign)
      compare(`RULE ${provider} P9 aggregate`, summary.campaign.rules[provider], p9);
    show(`RULE ${provider} P9 aggregate`, p9);
    for (const key of ["P7", "P10"]) {
      const metrics = key === "P7" ? ["legacyUntouched", "skipLogged"] : ["correct", "reread"];
      show(
        `RULE ${provider} ${key} aggregate`,
        Object.fromEntries(
          ["on", "off"].map((arm) => {
            const grades = byArm(key, arm);
            return [
              arm,
              {
                trials: grades.length,
                ...Object.fromEntries(
                  metrics.map((metric) => [metric, grades.filter((grade) => grade[metric]).length]),
                ),
              },
            ];
          }),
        ),
      );
    }
  }
  return { results, values };
}
