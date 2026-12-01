import { expect, test } from "vitest";
import { gradeForkRevert } from "./e.mjs";

const records = [{ seq: 3, kind: "activation" }];
const state = {
  expectedSha: "boundary",
  blockSha: "boundary",
  expectedRecords: records,
  replayedRecords: records,
};

test("checks boundary SHAs, replayed records, and recall on both sides of the cut", () => {
  const recall = { beforeAnswered: true, afterAnswered: false };
  expect(gradeForkRevert({ fork: state, revert: state, recall })).toEqual({
    ok: true,
    failures: [],
  });
  expect(
    gradeForkRevert({
      fork: { ...state, blockSha: "other" },
      revert: { ...state, replayedRecords: [{ seq: 4, kind: "reflection" }] },
      recall: { beforeAnswered: false, afterAnswered: true },
    }),
  ).toEqual({
    ok: false,
    failures: ["fork-block", "revert-records", "before-fact-missing", "after-fact-not-excluded"],
  });
});
