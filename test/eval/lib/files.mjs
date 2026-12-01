import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const writeJson = (dir, name, value) =>
  writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });

export function readTrace(dir, name) {
  const file = join(dir, `${name}.jsonl`);
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .slice(0, -1)
        .filter(Boolean)
        .map((row) => JSON.parse(row))
    : [];
}
