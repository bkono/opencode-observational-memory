import { expect, test } from "vitest";
import { gradeChildren } from "./d.mjs";

const child = { sha: "same", toolNames: ["read", "grep"] };

test("requires unchanged child hashes and the OM-off tool set, regardless of ordering", () => {
  expect(
    gradeChildren({ requests: [{ pre: child, post: child }], offToolNames: ["grep", "read"] }),
  ).toEqual({ ok: true, requests: 1, failures: [] });
});

test("accepts removal of the globally registered recall tool before a child request is sent", () => {
  const pre = { ...child, toolNames: [...child.toolNames, "om_recall"] };
  expect(
    gradeChildren({ requests: [{ pre, post: child }], offToolNames: child.toolNames }).ok,
  ).toBe(true);
});

test("reports child mutation, leaked recall, and missing control evidence", () => {
  const request = { pre: child, post: { sha: "changed", toolNames: ["read", "om_recall"] } };
  expect(gradeChildren({ requests: [request], offToolNames: child.toolNames }).failures).toEqual(
    ["sha", "tools", "recall-tool"].map((reason) => ({ index: 0, reason })),
  );
  expect(gradeChildren({ requests: [{ pre: child, post: child }] }).ok).toBe(false);
  expect(gradeChildren({ requests: [], offToolNames: child.toolNames }).ok).toBe(false);
});
