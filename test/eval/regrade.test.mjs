import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { writeJson } from "./lib/files.mjs";

test("regrades a recorded lane with a manual row absent from the final window", async () => {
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
    const { regrade } = await import("./regrade.mjs");
    expect(regrade(dir)).toEqual(live);
    rmSync(join(dir, "rows-manual.json"));
    expect(() => regrade(dir)).toThrow("rows-manual.json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
