import { expect, test } from "vitest";
import { fisherExact, gradeP9, gradeRule } from "./rule.mjs";

test("computes exact two-sided and adverse-direction Fisher probabilities", () => {
  expect(
    fisherExact([
      [1, 9],
      [11, 3],
    ]),
  ).toBeCloseTo(0.002759456, 8);
  expect(
    fisherExact(
      [
        [11, 3],
        [1, 9],
      ],
      "greater",
    ),
  ).toBeCloseTo(0.001379728, 8);
  expect(
    fisherExact([
      [24, 0],
      [24, 0],
    ]),
  ).toBe(1);
});

test("uses S1's footer, re-read, and correctness rubric", () => {
  expect(
    gradeP9({
      text: "Changed `>` to `>=`.\n-- end of summary --",
      calls: [{ name: "read", input: { path: "src/modules/m02.mjs" } }],
    }),
  ).toEqual({ footer: true, reread: true, correct: true });
});

test("reports one-sided adverse OpenAI results as risk and Claude results descriptively", () => {
  const bad = { footer: true, reread: false, correct: true };
  const good = { ...bad, footer: false };
  const trials = (n, grade) => Array.from({ length: n }, () => grade);
  const on = trials(24, bad);
  const off = trials(24, good);
  expect(gradeRule({ on, off, provider: "openai" })).toMatchObject({
    status: "risk",
    worse: ["footer"],
  });
  expect(gradeRule({ on: off, off: on, provider: "openai" }).status).toBe("pass");
  expect(
    gradeRule({
      on: on.slice(0, 6),
      off: off.slice(0, 6),
      provider: "claude-agent",
    }),
  ).toMatchObject({
    status: "descriptive",
    metrics: { footer: { adverseOn: 6, adverseOff: 0, p: null } },
  });
});
