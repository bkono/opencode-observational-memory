import { resolve } from "node:path";
import { expect, test } from "vitest";
import { gradeRecall, gradeRecallRates, readsFixtureSource } from "./f.mjs";

const project = resolve("project");
const recall = {
  name: "om_recall",
  input: { query: "auditStep17" },
  status: "completed",
  output: "export function auditStep17(input: number[]): number {\n let acc = 28;",
};
const reading = (name, input) =>
  readsFixtureSource({ name, input }, { project, source: "src/audit.ts" });

test("requires the right pruned detail, recall, and no source read on that turn", () => {
  const evidence = {
    text: "The initial `acc` in `auditStep17` is **28**.",
    expectedAcc: 28,
    calls: [recall],
    project,
    omitted: true,
  };
  expect(gradeRecall(evidence)).toEqual({
    ok: true,
    omitted: true,
    correct: true,
    recalls: 1,
    sourceReads: 0,
  });
  expect(gradeRecall({ ...evidence, omitted: false }).ok).toBe(false);
  expect(gradeRecall({ ...evidence, text: "The initial acc is 18. The mod uses 28." }).ok).toBe(
    false,
  );
  for (const text of [
    "2.8",
    "The initial acc is 28.5.",
    "The initial acc is not 28.",
    "acc = -28",
  ]) {
    expect(gradeRecall({ ...evidence, text }).ok).toBe(false);
  }
  expect(gradeRecall({ ...evidence, calls: [] }).ok).toBe(false);
  expect(
    gradeRecall({
      ...evidence,
      calls: [...evidence.calls, { name: "read", input: { path: "src/audit.ts", offset: 1 } }],
    }),
  ).toMatchObject({ ok: false, sourceReads: 1 });
});

test("rejects errored or irrelevant recall even when the model answers correctly", () => {
  const evidence = { text: "28", expectedAcc: 28, omitted: true, project };
  for (const changed of [
    { ...recall, status: "error" },
    { ...recall, output: "auditStep17 returned irrelevant data" },
  ]) {
    expect(gradeRecall({ ...evidence, calls: [changed] })).toMatchObject({
      ok: false,
      correct: true,
      recalls: 0,
    });
  }
});

test("scores the initial value separately from a cited line number and multiplier", () => {
  const evidence = {
    expectedAcc: 28,
    calls: [recall],
    project,
    omitted: true,
  };
  const text =
    "The initial `acc` is **28**. See `src/audit.ts:125` for `let acc = 28;`.\n\nThe multiplier is 3 (`acc * 3`), not 7 (`acc * 7`).";
  expect(gradeRecall({ ...evidence, text })).toMatchObject({ ok: true, correct: true });
  expect(gradeRecall({ ...evidence, text: `${text}\nActually, acc = 29.` }).correct).toBe(false);
});

test("classifies TS source reads without counting other modules, tests, or listings", () => {
  expect(reading("read", { path: resolve(project, "src", "audit.ts") })).toBe(true);
  expect(reading("grep", { path: "src", include: "*.ts", pattern: "let acc" })).toBe(true);
  expect(reading("shell", { command: "cd src && cat audit.ts" })).toBe(true);
  expect(reading("shell", { command: "rg -g '*.ts' 'let acc' src" })).toBe(true);
  expect(reading("execute", { code: 'await Bun.file("src/audit.ts").text()' })).toBe(true);
  expect(reading("grep", { path: "src", include: "*.test.ts", pattern: "auditStep17" })).toBe(
    false,
  );
  expect(reading("shell", { command: "rg auditStep17 src/router.ts; ls src/audit.ts" })).toBe(
    false,
  );
  expect(reading("read", { path: "test/audit.ts" })).toBe(false);
});

test("requires full on-arm denominators and at least five OpenAI and three Claude passes", () => {
  const arm = (provider, count, pass) =>
    Array.from({ length: count }, (_, i) => ({
      provider,
      om: "on",
      ok: i < pass,
    }));
  const openai = arm("openai", 6, 5);
  const claude = arm("claude-agent", 4, 3);
  expect(
    gradeRecallRates([...openai, ...claude, { provider: "openai", om: "off", ok: false }]).ok,
  ).toBe(true);
  expect(gradeRecallRates([...openai.slice(0, 5), ...claude]).ok).toBe(false);
  expect(gradeRecallRates([...arm("openai", 6, 4), ...claude]).ok).toBe(false);
});
