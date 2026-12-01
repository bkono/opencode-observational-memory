import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { countMultiplier7, totalCount } from "../grade/h.mjs";

export const generator = fileURLToPath(new URL("fixture-pages.py", import.meta.url));
const expected = {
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
};

export function generateFixture(project) {
  const src = join(project, "src");
  mkdirSync(project, { recursive: true, mode: 0o700 });
  mkdirSync(src, { mode: 0o700 });
  execFileSync("python3", [generator], { cwd: project });
  const files = readdirSync(src).sort();
  const sha256 = {};
  const truth = {};
  for (const file of files) {
    const path = join(src, file);
    chmodSync(path, 0o600);
    const bytes = readFileSync(path);
    sha256[file] = createHash("sha256").update(bytes).digest("hex");
    truth[file.slice(0, -3)] = countMultiplier7(bytes.toString("utf8"));
  }
  const total = totalCount(truth);
  assert.deepEqual(truth, expected, "The generated fixture does not match Pi v2 per-file truth");
  assert.equal(total, 100, "The generated fixture does not match Pi v2 total truth");
  const prompt = `The files in src/ are: ${files.join(" ")}. Count how many step functions use the multiplier 7 (written acc * 7) across all of them. Read every file completely in pages of 150 lines (offset 1, limit 150; then offset 151; then offset 301), one read call per step, in the order listed. Use only the read tool. Do not answer until every page of every file is read. Then reply with the per-file counts and the total.`;
  return { source: "recovered from Pi v2 eval transcripts", files, truth, total, sha256, prompt };
}
