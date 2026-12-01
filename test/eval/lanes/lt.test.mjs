import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateTokenCount } from "tokenx";
import { expect, test } from "vitest";
import { loadSeed } from "./lt.mjs";

test("packs observation chunks into the reflection seed band without overshooting", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-eval-seed-"));
  try {
    for (const [index, count] of [300, 50].entries()) {
      const words = Array.from({ length: count }, (_, i) => `marker${i.toString(36)}`).join(" ");
      const text = `<observations>\nDate: Jan 1, 2026\n* 🟡 (14:12) The archive contained ${words}\n</observations>`;
      writeFileSync(join(dir, `${index}.res.json`), JSON.stringify({ ok: true, text }));
    }
    const tokens = loadSeed(dir).reduce((sum, chunk) => sum + estimateTokenCount(chunk), 0);
    expect(tokens).toBeGreaterThanOrEqual(39_600);
    expect(tokens).toBeLessThanOrEqual(39_800);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
