import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { isTransientProvider, runAttempts } from "./attempt.mjs";

test("retains the failed provider attempt and retries its lane exactly once", async () => {
  const out = mkdtempSync(join(tmpdir(), "om-p7-attempt-"));
  const seen = [];
  try {
    const job = { kind: "H", id: "openai-on-1", model: { providerID: "openai" }, om: "on" };
    const result = await runAttempts({
      job,
      out,
      retry: true,
      async run(root) {
        seen.push(root);
        throw Object.assign(new Error("Provider overloaded"), { providerError: { status: 503 } });
      },
    });
    expect(result.status).toBe("failed");
    expect(seen).toEqual([out, join(out, "retries", "H", job.id)]);
    for (const attempt of result.attempts) {
      expect(JSON.parse(readFileSync(join(out, attempt.evidence, "attempt.json"), "utf8"))).toEqual(
        JSON.parse(JSON.stringify(attempt)),
      );
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("does not mistake auth, quota, overflow, or a rejected grade for a transient provider error", () => {
  expect(isTransientProvider({ status: 502, message: "Claude Code is not logged in" })).toBe(false);
  expect(isTransientProvider({ status: 429, message: "Insufficient quota" })).toBe(false);
  expect(isTransientProvider({ status: 500, message: "context_length_exceeded" })).toBe(false);
  expect(isTransientProvider()).toBe(false);
});
