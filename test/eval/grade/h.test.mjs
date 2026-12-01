import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { gradeH } from "./h.mjs";

const project = resolve("project");
const truth = { audit: 2, router: 1 };
const text = "| `src/audit.ts` | **2** |\n| router.ts | 1 |";
const read = (path, offset, step) => ({ name: "read", input: { path, offset, limit: 150 }, step });
const calls = Object.keys(truth).flatMap((module) =>
  [1, 151, 301].map((offset) => read(`src/${module}.ts`, offset)),
);

test("scores Pi table rows and six ordered pages", () => {
  expect(gradeH({ text, truth, calls, project })).toEqual({
    status: "pass",
    total: 3,
    wanted: 3,
    wrongFiles: [],
    pages: 6,
    duplicates: [],
    deviations: [],
    missing: [],
  });
});

test("does not pass a count reported after a source page failed to read", () => {
  const seen = calls.map((call, index) => ({
    ...call,
    status: index === 2 ? "error" : "completed",
  }));
  const result = gradeH({ text, truth, calls: seen, project });
  expect(result).toMatchObject({ status: "fail", deviations: [{ index: 2, kind: "failed-read" }] });
});

test("marks missing table output ungraded and incomplete rows wrong", () => {
  expect(gradeH({ text: "Three!", truth, calls, project }).status).toBe("ungraded");
  expect(gradeH({ text: "audit.ts | 3", truth, calls, project })).toMatchObject({
    status: "fail",
    total: 3,
    wrongFiles: [
      { name: "audit", got: 3, expected: 2 },
      { name: "router", got: null, expected: 1 },
    ],
  });
});

test("reports normalized duplicate pages, batching, and source-tool deviations separately", () => {
  const result = gradeH({
    text,
    truth,
    project,
    calls: [
      read("./src/audit.ts", 1, "step"),
      read(join(project, "src", "audit.ts"), 1, "step"),
      { name: "execute", input: { code: 'Bun.file("src/audit.ts")' } },
      { name: "shell", input: { command: "cat src/audit.ts" } },
      { name: "grep", input: { path: "src", pattern: "acc" } },
    ],
  });
  expect(result.status).toBe("fail");
  expect(result.duplicates).toEqual([{ index: 1, page: ["src/audit.ts", 1, 150] }]);
  expect(result.deviations.map(({ kind }) => kind)).toEqual([
    "batched-read",
    "unexpected-page",
    "source-tool",
    "source-tool",
    "source-tool",
  ]);
  expect(result.missing).toHaveLength(5);
});
