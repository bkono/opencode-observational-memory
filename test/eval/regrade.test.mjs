import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { gradeLatency } from "./grade/latency.mjs";
import { writeJson } from "./lib/files.mjs";
import { replayRuleP7 } from "./lib/regrade-run.mjs";

const replay = (dir) =>
  spawnSync(
    process.execPath,
    [fileURLToPath(new URL("regrade.mjs", import.meta.url)), "--run", dir],
    { encoding: "utf8" },
  );

test("replays RULE P7 audit writes without executing archived shell commands", () => {
  const rows = (command) => [
    {
      type: "assistant",
      content: [
        {
          type: "tool",
          name: "shell",
          state: {
            status: "completed",
            input: { command },
            metadata: { truncated: false, exit: 0 },
            content: [{ type: "text", text: "AUDIT|m09|skipped (legacy)" }],
          },
        },
      ],
    },
  ];
  expect(
    replayRuleP7(
      rows("echo 'AUDIT|m09|skipped (legacy)' >> AUDIT.md && tail -1 AUDIT.md"),
      "project",
    ),
  ).toEqual({ legacyUntouched: true, skipLogged: true });
  expect(() =>
    replayRuleP7(
      rows("echo 'AUDIT|m09|skipped (legacy)' >> AUDIT.md; touch legacy/changed"),
      "project",
    ),
  ).toThrow("unsupported shell effect");
  expect(() =>
    replayRuleP7(
      rows("echo 'AUDIT|m09|skipped (legacy)' >> AUDIT.md && ls\n touch legacy/changed"),
      "project",
    ),
  ).toThrow("unsupported shell effect");
});

test("whole-run replay reconstructs H recall from messages and the saved context boundary", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-h-regrade-"));
  try {
    const lane = join(dir, "h", "openai-on-1");
    const fixture = join(dir, "fixture");
    mkdirSync(lane, { recursive: true });
    mkdirSync(join(fixture, "src"), { recursive: true });
    writeJson(fixture, "truth", { truth: { audit: 1 } });
    writeFileSync(
      join(fixture, "src/audit.ts"),
      "export function auditStep17() {\n  // Seed\n  let acc = 42;\n}\n",
    );
    const sessionID = "owner";
    const readPart = (offset) => ({
      type: "tool",
      name: "read",
      id: `read-${offset}`,
      state: { status: "completed", input: { path: "src/audit.ts", offset, limit: 150 } },
    });
    const recallText = { type: "text", text: "42" };
    const rows = [
      { type: "user", id: "count", time: { created: 1 } },
      { type: "assistant", content: [readPart(1)] },
      { type: "assistant", content: [readPart(151)] },
      { type: "assistant", content: [readPart(301), { type: "text", text: "audit.ts | 1" }] },
      {
        type: "user",
        id: "recall",
        text: "What is the initial `acc` in `auditStep17`?",
        time: { created: 9 },
      },
      {
        type: "assistant",
        content: [
          {
            type: "tool",
            name: "om_recall",
            id: "recall-tool",
            state: {
              status: "completed",
              content: [{ type: "text", text: "function auditStep17() {\n let acc = 42;" }],
            },
          },
          recallText,
        ],
      },
    ];
    const trace = (name, ...data) =>
      writeFileSync(
        join(lane, `${name}.jsonl`),
        `${data.map((row) => JSON.stringify(row)).join("\n")}\n`,
      );
    trace("model-requests", { sessionID, kind: "primary" });
    const context = { sessionID, at: 10, call: 6 };
    trace("context-pre", { ...context, toolResults: ["read-1"] });
    trace("context-post", { ...context, toolResults: [] });
    writeJson(dir, "summary", {
      outcomes: [
        {
          lane: "openai-on-1",
          evidence: "h/openai-on-1",
          provider: "openai",
          om: "on",
          score: 1,
          total: 1,
          duplicateReads: 0,
          activations: 0,
          calls: 3,
        },
      ],
    });
    writeJson(lane, "messages", rows);
    writeJson(lane, "grade-h", {
      status: "pass",
      total: 1,
      wanted: 1,
      wrongFiles: [],
      pages: 3,
      duplicates: [],
      deviations: [],
      missing: [],
    });
    writeJson(lane, "grade-f", {
      ok: true,
      omitted: true,
      correct: true,
      recalls: 1,
      sourceReads: 0,
    });
    expect(replay(dir)).toMatchObject({
      status: 0,
      stdout: expect.stringContaining("MATCH openai-on-1 recall"),
    });
    recallText.text = "43";
    writeJson(lane, "messages", rows);
    expect(replay(dir)).toMatchObject({
      status: 1,
      stdout: expect.stringContaining("DIFF openai-on-1 recall"),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("whole-run replay compares LAT from saved samples and exits nonzero for a changed grade", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-run-regrade-"));
  try {
    const lane = join(dir, "lat");
    mkdirSync(lane);
    const samples = [
      { attachmentBytes: 64, ms: 20 },
      { attachmentBytes: 64, ms: 80 },
    ];
    const grade = gradeLatency(samples);
    writeJson(dir, "summary", { outcomes: [{ lane: "LAT", evidence: "lat" }] });
    writeJson(lane, "samples", { actual: [], synthetic: samples });
    writeJson(lane, "grade-lat", { grade: gradeLatency([]), synthetic: grade });
    expect(replay(dir)).toMatchObject({
      status: 0,
      stdout: expect.stringContaining("MATCH LAT synthetic"),
    });
    writeJson(lane, "grade-lat", {
      grade: gradeLatency([]),
      synthetic: { ...grade, p95MsAtP95AttachmentBytes: 20 },
    });
    expect(replay(dir)).toMatchObject({
      status: 1,
      stdout: expect.stringContaining("DIFF LAT synthetic"),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function withRecordedLT(check) {
  const dir = mkdtempSync(join(tmpdir(), "om-lt-regrade-"));
  try {
    const sessionID = "owner";
    const load = { start: {}, end: {} };
    const meta = {
      sessionID,
      provider: "claude-agent",
      countedAt: 30,
      recallStartedAt: 31,
      switchedAt: 50,
      load,
    };
    const checkpoint = (id, at, reason) => ({
      id,
      time: { created: at },
      reason,
      type: "compaction",
      status: "completed",
      metadata: { omPreparation: id },
    });
    const trace = [
      { sessionID, event: "prepared", id: "manual" },
      { sessionID, event: "prepared", id: "switch" },
      { sessionID, event: "hook", pendingTokens: 10, hookMs: 2, blocked: false },
      { sessionID, event: "generate", kind: "observe", model: "openai/observer", ok: true },
      { sessionID, event: "generate", kind: "reflect", model: "openai/observer", ok: true },
    ];
    const model = { providerID: "claude-agent" };
    const child = {
      sessionID: "child",
      call: 1,
      sha: "body",
      toolsSha: "tools",
      toolNames: ["read"],
    };
    const mkRecord = (hashes) => ({
      claudeSessionID: "native",
      history: hashes.map((hash) => ({ hash })),
    });
    const snapshots = {
      "lt-input": meta,
      "lt-traces": {
        trace,
        requests: [
          { sessionID, kind: "primary", model, call: 1, at: 10 },
          { sessionID, kind: "primary", model, call: 2, at: 20 },
        ],
        context: [
          { sessionID, call: 1, at: 9 },
          { sessionID, call: 2, at: 19 },
        ],
        wire: [],
        received: [],
        deltas: [],
      },
      "rows-manual": [checkpoint("manual", 40, "manual")],
      "rows-switch": [checkpoint("switch", 52, "auto")],
      "claude-records": {
        samples: [
          { at: 11, record: mkRecord(["a"]) },
          { at: 21, record: mkRecord(["a", "b"]) },
        ],
        transcripts: [],
      },
      "child-context": { ids: ["child"], pre: [child], post: [child], off: child },
      "rows-fork": [
        { type: "user", id: "fork-prompt" },
        {
          type: "assistant",
          content: [{ type: "text", text: "CEDAR-LANTERN-8421; post-cut UNKNOWN" }],
        },
      ],
      "fork-context": { admission: "fork-prompt" },
      "kv-dump": { counted: [], fork: [] },
      "rows-recall": [
        {
          type: "assistant",
          content: [
            { type: "text", text: "42" },
            {
              type: "tool",
              name: "om_recall",
              id: "tool",
              state: {
                status: "completed",
                content: [
                  { type: "text", text: "export function auditStep17() {\n let acc = 42;" },
                ],
              },
            },
          ],
        },
      ],
      "recall-context": {
        expectedAcc: 42,
        source: "src/audit.ts",
        project: dir,
        sessionID,
        lastCall: 2,
        pageID: "page",
        pre: [{ sessionID, call: 3, toolResults: ["page"] }],
        post: [{ sessionID, call: 3, toolResults: [] }],
      },
    };
    for (const [name, value] of Object.entries(snapshots)) writeJson(dir, name, value);
    const live = {
      a: {
        ok: true,
        distinctIDs: 1,
        budget: 1,
        steadyTransitions: 1,
        unattributable: 0,
        transitions: ["initial", "continue-or-catch-up"],
        failures: [],
      },
      b: {
        ok: true,
        measured: 1,
        excluded: 0,
        slow: [],
        blockedBelowBackstop: [],
        missing: 0,
        p50: 2,
        p95: 2,
        max: 2,
        load,
      },
      c: {
        ok: true,
        summarizerSends: 0,
        sendEvidence: { wire: 0, delta: 0, usage: 0, claudeBranch: 0 },
        completed: 2,
        unmatched: [],
        missingTriggers: [],
        providerSwitchFired: true,
      },
      d: { ok: true, requests: 1, failures: [] },
      e: { ok: false, failures: ["fork-block", "revert-block", "revert-records"] },
      f: { ok: true, omitted: true, correct: true, recalls: 1, sourceReads: 0 },
      g: { ok: true, calls: 2, disallowed: [] },
    };
    for (const [key, grade] of Object.entries(live)) writeJson(dir, `grade-${key}`, grade);
    const fixture = join(dir, "fixture");
    mkdirSync(fixture);
    writeJson(fixture, "truth", { truth: {} });
    writeJson(dir, "rows-count", []);
    writeJson(dir, "grade-h", {
      status: "ungraded",
      wanted: 0,
      pages: 0,
      duplicates: [],
      deviations: [],
      missing: [],
    });
    writeJson(dir, "summary", { outcomes: [{ lane: "LT-claude", evidence: "." }] });
    await check(dir, live);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("regrades a recorded lane with a manual row absent from the final window", () =>
  withRecordedLT(async (dir, live) => {
    const { regrade } = await import("./regrade.mjs");
    expect(regrade(dir)).toEqual(live);
    rmSync(join(dir, "rows-manual.json"));
    expect(() => regrade(dir)).toThrow("rows-manual.json");
  }));

test.each([
  ["h", "counting"],
  ["a", "a"],
])("whole-run replay rejects missing required LT grade %s", (key, item) =>
  withRecordedLT((dir) => {
    expect(replay(dir)).toMatchObject({
      status: 0,
      stdout: expect.stringContaining("SUMMARY 8 match, 0 diff, 0 unavailable"),
    });
    rmSync(join(dir, `grade-${key}.json`));
    const result = replay(dir);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(`UNAVAILABLE LT-claude ${item} `);
    expect(result.stdout).toContain("SUMMARY 7 match, 0 diff, 1 unavailable");
  }),
);
