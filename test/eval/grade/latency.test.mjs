import { expect, test } from "vitest";
import { gradeLatency, ols } from "./latency.mjs";

test("fits latency against attachment bytes and reports nearest-rank p95 by byte decile", () => {
  const samples = Array.from({ length: 20 }, (_, i) => ({
    attachmentBytes: 20 - i,
    ms: 2 + 3 * (20 - i),
    rows: 15,
    jsonBytes: 500,
  }));
  const result = gradeLatency([...samples, { attachmentBytes: -1, ms: 5 }]);
  expect(result).toMatchObject({
    samples: 20,
    rejected: 1,
    fit: { slope: 3, intercept: 2, rSquared: 1 },
    p95AttachmentBytes: 19,
    p95MsAtP95AttachmentBytes: 59,
    needsRowEvents: true,
  });
  expect(result.deciles).toHaveLength(10);
  expect(result.deciles[0]).toEqual({ decile: 1, count: 2, minBytes: 1, maxBytes: 2, p95Ms: 8 });
  expect(result.deciles[9]).toEqual({
    decile: 10,
    count: 2,
    minBytes: 19,
    maxBytes: 20,
    p95Ms: 62,
  });
});

test("uses all samples tied at the decision size regardless of input order", () => {
  const samples = [100, 120, 90, 130, 110].map((ms) => ({ ms, attachmentBytes: 64 }));
  for (const input of [samples, samples.toReversed()]) {
    expect(gradeLatency(input)).toMatchObject({
      p95AttachmentBytes: 64,
      p95MsAtP95AttachmentBytes: 130,
    });
  }
});

test("does not invent a fit or a threshold decision with no samples or byte variation", () => {
  expect(gradeLatency([])).toMatchObject({ fit: null, deciles: [], needsRowEvents: null });
  expect(
    ols([
      { bytes: 0, ms: 5 },
      { bytes: 0, ms: 7 },
    ]),
  ).toEqual({ slope: null, intercept: 6, rSquared: null });
});
