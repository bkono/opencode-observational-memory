import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { generateFixture } from "./fixture.mjs";

const pythonMissing = spawnSync("python3", ["--version"]).error?.code === "ENOENT";
if (pythonMissing) console.warn("Skipping the Pi fixture test because python3 is not on PATH");
test.skipIf(pythonMissing)("reproduces the Pi per-module counts and 100 total", () => {
  const project = mkdtempSync(join(tmpdir(), "om-pages-"));
  try {
    const fixture = generateFixture(project);
    expect(fixture.truth).toEqual({
      audit: 14,
      auth: 9,
      billing: 6,
      cache: 5,
      ledger: 6,
      mailer: 6,
      metrics: 9,
      queue: 7,
      render: 9,
      router: 6,
      schema: 4,
      search: 6,
      session: 8,
      upload: 5,
    });
    expect(fixture.total).toBe(100);
    expect(fixture.files).toHaveLength(14);
    for (const file of fixture.files) {
      expect(readFileSync(join(project, "src", file), "utf8").split("\n")).toHaveLength(423);
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
