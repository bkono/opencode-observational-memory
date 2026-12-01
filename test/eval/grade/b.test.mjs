import { expect, test } from "vitest";
import { gradeHooks } from "./b.mjs";

const hook = (hookMs, pendingTokens = 500, blocked = false) => ({ hookMs, pendingTokens, blocked });

test("scores only non-block hooks below the backstop and reports load and percentiles", () => {
  const load = { start: { oneMinute: 1, cpuCount: 8 }, end: { oneMinute: 2, cpuCount: 8 } };
  expect(gradeHooks([hook(5), hook(15), hook(49), hook(150, 60_000, true)], load)).toMatchObject({
    ok: true,
    measured: 3,
    excluded: 1,
    p50: 15,
    p95: 49,
    max: 49,
    load,
  });
});

test("fails at 50 ms, on a block below the backstop, and on no observations", () => {
  expect(gradeHooks([hook(50), hook(100, 55_000, true)])).toMatchObject({
    ok: false,
    slow: [hook(50)],
    blockedBelowBackstop: [hook(100, 55_000, true)],
  });
  expect(gradeHooks([]).ok).toBe(false);
  expect(gradeHooks([{ hookMs: 5, pendingTokens: 4 }]).missing).toBe(1);
});
