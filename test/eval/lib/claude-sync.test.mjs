import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { classifyClaudeTransition, listClaudeTranscripts } from "./claude-sync.mjs";

test("classifies what the Claude record can prove without inventing the sync decision", () => {
  const first = { claudeSessionID: "one" };
  const same = { ...first, history: [{ hash: "next" }] };
  const changed = { ...same, claudeSessionID: "two" };
  expect(classifyClaudeTransition(null, null)).toBe("missing");
  expect(classifyClaudeTransition(null, first)).toBe("initial");
  expect(classifyClaudeTransition(first, same)).toBe("continue-or-catch-up");
  expect(classifyClaudeTransition(same, changed)).toBe("fresh-or-changed");
});

test("reports compaction prompts only from new transcripts beside the known primary", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "om-eval-transcripts-"));
  const folder = join(configDir, "projects", "fixture");
  const unrelated = join(configDir, "projects", "other");
  const id = "00000000-0000-0000-0000-000000000001";
  const line = (type) =>
    JSON.stringify({
      type,
      message: {
        content:
          "Summarize only what the user and the assistant said and did. Do not continue the task or call tools.",
      },
    });
  try {
    mkdirSync(folder, { recursive: true });
    mkdirSync(unrelated);
    writeFileSync(join(folder, "primary.jsonl"), line("user"));
    writeFileSync(join(folder, `${id}.jsonl`), line("user"));
    writeFileSync(join(unrelated, `${id}.jsonl`), line("user"));
    writeFileSync(join(folder, "00000000-0000-0000-0000-000000000002.jsonl"), line("assistant"));
    const evidence = await listClaudeTranscripts({ configDir, ids: ["primary"], since: 0 });
    expect(evidence.filter(({ compaction }) => compaction)).toEqual([
      { claudeSessionID: id, bytes: expect.any(Number), compaction: true },
    ]);
    expect(evidence).toHaveLength(2);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});
