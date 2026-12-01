import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

test("reports blocked lanes and writes private artifacts without running OpenCode", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-eval-report-"));
  try {
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("run.mjs", import.meta.url)),
        "--lanes",
        "LT,G,H,RULE,LAT,G",
        "--out",
        dir,
      ],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("needs phase 5/6 merged");
    const json = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
    expect(json.head).toMatch(/^[a-f0-9]{40}$/);
    expect(json.outcomes.map(({ lane, status }) => [lane, status])).toEqual(
      ["LAT", "LT", "G", "H", "RULE"].map((lane) => [lane, "blocked"]),
    );
    const report = readFileSync(join(dir, "report.md"), "utf8");
    for (const { lane, status } of json.outcomes) expect(report).toContain(`${lane}: ${status}`);
    for (const file of ["summary.json", "report.md"]) {
      expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
