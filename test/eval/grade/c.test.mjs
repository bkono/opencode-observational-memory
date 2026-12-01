import { expect, test } from "vitest";
import { gradeCompaction } from "./c.mjs";

const checkpoint = (trigger, preparation) => ({
  id: trigger,
  sessionID: "owner",
  trigger,
  status: "completed",
  metadata: { omPreparation: preparation },
});
const prepared = (id, sessionID = "owner") => ({ event: "prepared", id, sessionID });
const checkpoints = [checkpoint("manual", "p1"), checkpoint("provider-switch", "p2")];

test("requires every completed checkpoint to match a session-scoped preparation", () => {
  const modelRequests = [{ kind: "primary" }, { kind: "title" }];
  expect(
    gradeCompaction({ modelRequests, checkpoints, trace: [prepared("p1"), prepared("p2")] }),
  ).toEqual({
    ok: true,
    summarizerSends: 0,
    sendEvidence: { wire: 0, delta: 0, usage: 0, claudeBranch: 0 },
    completed: 2,
    unmatched: [],
    missingTriggers: [],
    providerSwitchFired: true,
  });
  expect(
    gradeCompaction({
      modelRequests,
      checkpoints,
      trace: [prepared("p1"), prepared("p2", "other")],
    }),
  ).toMatchObject({
    ok: false,
    unmatched: ["provider-switch"],
    missingTriggers: ["provider-switch"],
  });
});

test("requires a matched switch even when the manual hook sends nothing", () => {
  expect(
    gradeCompaction({
      modelRequests: [{ kind: "compaction" }],
      checkpoints: checkpoints.slice(0, 1),
      trace: [prepared("p1")],
    }),
  ).toMatchObject({
    ok: false,
    summarizerSends: 0,
    providerSwitchFired: false,
    missingTriggers: ["provider-switch"],
  });
  expect(
    gradeCompaction({
      modelRequests: [{ kind: "compaction" }],
      checkpoints,
      trace: [prepared("p1"), prepared("p2")],
    }),
  ).toMatchObject({ ok: true, summarizerSends: 0 });
});

test.each([
  ["delta", { deltas: [{ type: "session.compaction.delta" }] }],
  [
    "wire",
    {
      wire: [
        { kind: "compaction", transport: "http" },
        { kind: "compaction", transport: "ws" },
      ],
    },
  ],
  ["usage", { checkpoints: [{ ...checkpoints[0], tokens: { input: 1 } }, checkpoints[1]] }],
  ["claudeBranch", { claudeBranches: [{ compaction: true }] }],
])("rejects %s send evidence even with matched OM preparations", (source, evidence) => {
  expect(
    gradeCompaction({
      modelRequests: [{ kind: "primary" }],
      checkpoints,
      trace: [prepared("p1"), prepared("p2")],
      ...evidence,
    }),
  ).toMatchObject({ ok: false, summarizerSends: source === "wire" ? 2 : 1 });
});
