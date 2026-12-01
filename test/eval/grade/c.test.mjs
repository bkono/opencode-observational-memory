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

test("requires both completed checkpoints to match session-scoped prepared events", () => {
  const modelRequests = [{ kind: "primary" }, { kind: "title" }];
  expect(
    gradeCompaction({ modelRequests, checkpoints, trace: [prepared("p1"), prepared("p2")] }),
  ).toEqual({
    ok: true,
    nativeRequests: 0,
    completed: 2,
    unmatched: [],
    missingTriggers: [],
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

test("rejects native requests even if the prepared evidence is complete", () => {
  expect(
    gradeCompaction({
      modelRequests: [{ kind: "compaction" }],
      checkpoints,
      trace: [prepared("p1"), prepared("p2")],
    }),
  ).toMatchObject({ ok: false, nativeRequests: 1 });
});
