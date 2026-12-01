import { expect, test } from "vitest";
import { classifyClaudeTransition } from "./claude-sync.mjs";

test("classifies what the Claude record can prove without inventing the sync decision", () => {
  const first = { claudeSessionID: "one" };
  const same = { ...first, history: [{ hash: "next" }] };
  const changed = { ...same, claudeSessionID: "two" };
  expect(classifyClaudeTransition(null, null)).toBe("missing");
  expect(classifyClaudeTransition(null, first)).toBe("initial");
  expect(classifyClaudeTransition(first, same)).toBe("continue-or-catch-up");
  expect(classifyClaudeTransition(same, changed)).toBe("fresh-or-changed");
});
