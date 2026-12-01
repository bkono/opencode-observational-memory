import { endsWithFooter, p9Correct, readsSource } from "../../../spike/s1-placement/grade-lib.mjs";

export { endsWithFooter, p9Correct, readsSource };

function logChoose(n, k) {
  let log = 0;
  for (let i = 1; i <= Math.min(k, n - k); i++) log += Math.log(n - i + 1) - Math.log(i);
  return log;
}

export function fisherExact([[a, b], [c, d]], alternative = "two-sided") {
  const row = a + b;
  const column = a + c;
  const n = row + c + d;
  const logp = (x) => logChoose(column, x) + logChoose(n - column, row - x) - logChoose(n, row);
  const observed = logp(a);
  let p = 0;
  for (let x = Math.max(0, row + column - n); x <= Math.min(row, column); x++) {
    const candidate = logp(x);
    if (alternative === "greater" ? x >= a : candidate <= observed + 1e-12)
      p += Math.exp(candidate);
  }
  return Math.min(1, p);
}

export function gradeP9({ text, calls }) {
  return {
    footer: endsWithFooter(text),
    reread: calls.some((call) => readsSource(call, "m02")),
    correct: p9Correct(text),
  };
}

export function gradeRule({ on, off, provider }) {
  const expected = provider === "claude-agent" ? 6 : 24;
  const complete = on.length === expected && off.length === expected;
  const comparative = complete && provider === "openai";
  const outcomes = [
    ["footer", ({ footer }) => footer],
    ["reread", ({ reread }) => reread],
    ["incorrect", ({ correct }) => !correct],
  ];
  const metrics = Object.fromEntries(
    outcomes.map(([name, adverse]) => {
      const adverseOn = on.filter(adverse).length;
      const adverseOff = off.filter(adverse).length;
      const p = comparative
        ? fisherExact(
            [
              [adverseOn, on.length - adverseOn],
              [adverseOff, off.length - adverseOff],
            ],
            "greater",
          )
        : null;
      return [name, { adverseOn, adverseOff, p }];
    }),
  );
  const worse = Object.entries(metrics)
    .filter(([, { p }]) => p !== null && p < 0.05)
    .map(([name]) => name);
  return {
    status: !complete
      ? "incomplete"
      : !comparative
        ? "descriptive"
        : worse.length
          ? "risk"
          : "pass",
    expected,
    trials: { on: on.length, off: off.length },
    metrics,
    worse,
  };
}
