import { expect, test } from "vitest";
import { gradeChildren } from "./d.mjs";

const child = { sha: "same", toolsSha: "tool schema", toolNames: ["read", "grep"] };

test("requires unchanged child hashes and the OM-off tool set, regardless of ordering", () => {
  expect(
    gradeChildren({
      requests: [{ pre: child, post: child }],
      offToolNames: ["grep", "read"],
      offToolsSha: child.toolsSha,
    }),
  ).toEqual({ ok: true, requests: 1, failures: [] });
});

test("rejects a changed tool description with the same tool names and request body", () => {
  expect(
    gradeChildren({
      requests: [{ pre: child, post: { ...child, toolsSha: "changed description" } }],
      offToolNames: child.toolNames,
      offToolsSha: child.toolsSha,
    }),
  ).toMatchObject({ ok: false, failures: [{ index: 0, reason: "tools" }] });
});

test("accepts removal of the globally registered recall tool before a child request is sent", () => {
  const pre = { ...child, toolNames: [...child.toolNames, "om_recall"] };
  expect(
    gradeChildren({
      requests: [{ pre, post: child }],
      offToolNames: child.toolNames,
      offToolsSha: child.toolsSha,
    }).ok,
  ).toBe(true);
});

test("reports child mutation, leaked recall, and missing control evidence", () => {
  const request = {
    pre: child,
    post: { sha: "changed", toolNames: ["read", "om_recall"], toolsSha: child.toolsSha },
  };
  expect(
    gradeChildren({
      requests: [request],
      offToolNames: child.toolNames,
      offToolsSha: child.toolsSha,
    }).failures,
  ).toEqual(["sha", "tools", "recall-tool"].map((reason) => ({ index: 0, reason })));
  expect(gradeChildren({ requests: [{ pre: child, post: child }] }).ok).toBe(false);
  expect(gradeChildren({ requests: [], offToolNames: child.toolNames }).ok).toBe(false);
});
