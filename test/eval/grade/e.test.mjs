import { expect, test } from "vitest";
import { gradeForkRevert } from "./e.mjs";

const entry = (id) => [id, "user", 1];
const chunk = (seq, anchor, unitIds) => ({
  v: 1,
  seq,
  at: seq,
  anchor,
  seen: [entry(anchor)],
  kind: "chunk",
  id: `chunk-${seq}`,
  range: `${unitIds[0]}:${unitIds.at(-1)}`,
  messageTokens: 10,
  observationTokens: 5,
  observations: "Observation",
  unitIds,
});
const kept = chunk(0, "surviving", ["surviving"]);
const removed = chunk(1, "deleted", ["deleted"]);
const rewind = { v: 1, seq: 3, at: 3, seen: [], kind: "rewind", source: "history", to: "deleted" };
const records = [kept, removed, rewind];
const fork = {
  expectedSha: "boundary",
  blockSha: "boundary",
  expectedRecords: [kept],
  replayedRecords: [kept],
};
const revert = {
  expectedSha: "boundary",
  blockSha: "boundary",
  expectedRecords: [kept],
  records,
  rewindSeq: 3,
  deletedUnitIds: ["deleted"],
};
const recall = { beforeAnswered: true, afterAnswered: false };

test("checks boundary SHAs, replayed records, and recall on both sides of the cut", () => {
  expect(gradeForkRevert({ fork, revert, recall })).toEqual({
    ok: true,
    failures: [],
  });
  expect(
    gradeForkRevert({
      fork: { ...fork, blockSha: "other" },
      revert: { ...revert, blockSha: "different" },
      recall: { beforeAnswered: false, afterAnswered: true },
    }),
  ).toEqual({
    ok: false,
    failures: ["fork-block", "revert-block", "before-fact-missing", "after-fact-not-excluded"],
  });
});

test("accepts a later observation of surviving and new units", () => {
  const later = chunk(4, "new", ["surviving", "new"]);
  expect(
    gradeForkRevert({ fork, revert: { ...revert, records: [...records, later] }, recall }),
  ).toEqual({ ok: true, failures: [] });
});

test("rejects a later chunk covering a deleted unit", () => {
  const later = chunk(4, "new", ["deleted", "new"]);
  expect(
    gradeForkRevert({ fork, revert: { ...revert, records: [...records, later] }, recall }),
  ).toEqual({ ok: false, failures: ["revert-deleted-units"] });
});

test("rejects a later reflection over a removed chunk", () => {
  const later = {
    v: 1,
    seq: 4,
    at: 4,
    seen: [],
    kind: "reflection",
    id: "reflection",
    observations: "Reflection",
    observationTokens: 5,
    exempt: [],
    foldedChunkIds: [removed.id],
  };
  expect(
    gradeForkRevert({ fork, revert: { ...revert, records: [...records, later] }, recall }),
  ).toEqual({ ok: false, failures: ["revert-deleted-units"] });
});

test.each([
  ["missing", [removed, rewind]],
  ["extra", [kept, removed, chunk(2, "surviving", ["surviving"]), rewind]],
])("rejects a %s retained record at the rewind", (_, actual) => {
  expect(gradeForkRevert({ fork, revert: { ...revert, records: actual }, recall })).toEqual({
    ok: false,
    failures: ["revert-records"],
  });
});
