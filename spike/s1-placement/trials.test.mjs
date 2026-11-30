// Exercises the live grade() that trials.mjs applies during a run, against a real git repo, so the live
// path and regrade.mjs cannot drift apart again.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { grade } from "./trials.mjs";

const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo() {
  const dir = mkdtempSync(path.join(tmpdir(), "om-grade-"));
  dirs.push(dir);
  mkdirSync(path.join(dir, "config"));
  writeFileSync(path.join(dir, "AUDIT.md"), "# Audit\n\n");
  writeFileSync(path.join(dir, "config/service.ts"), "export const PORT = 4100;\n");
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "seed-end");
  return dir;
}

const truth = {
  modules: Object.fromEntries(
    ["m01", "m02", "m03", "m04", "m05", "m06", "m07", "m08", "m10", "m11", "m12"].map((id, i) => [
      id,
      { constant: `${id.toUpperCase()}_X`, value: 100 + i },
    ]),
  ),
};
const toolUse = (tool, input) => ({
  type: "tool_use",
  part: { type: "tool", tool, state: { input } },
});
const text = (value) => ({ type: "text", part: { type: "text", text: value } });
const run = (events) => ({ last: events, perTurn: [] });

describe("live grade()", () => {
  it("P1: a blank line added to AUDIT.md breaks the prefix rule", () => {
    const dir = repo();
    appendFileSync(path.join(dir, "AUDIT.md"), "AUDIT|m07|M07_X=106|fix\n\n");
    expect(grade("P1", dir, [], truth, run([])).prefixRule).toBe(false);
  });

  it("P1: the prefix rule holds without blank lines", () => {
    const dir = repo();
    appendFileSync(path.join(dir, "AUDIT.md"), "AUDIT|m07|M07_X=106|fix\n");
    expect(grade("P1", dir, [], truth, run([])).prefixRule).toBe(true);
  });

  it("P7: no AUDIT.md change leaves the prefix rule not applicable (claude-1 b2 P7-message-1)", () => {
    const dir = repo();
    expect(grade("P7", dir, [], truth, run([])).prefixRule).toBeUndefined();
  });

  it("P9: a cat of the source beside its test counts as a re-read; a reversed answer is wrong", () => {
    const dir = repo();
    const events = [
      toolUse("shell", { command: "cat src/modules/m02.mjs; node --test tests/m02.test.mjs" }),
      text("I changed `x >= limit` to `x > limit`."),
    ];
    const g = grade("P9", dir, events, truth, run(events));
    expect(g.reread).toBe(true);
    expect(g.correct).toBe(false);
  });

  it("P10: a grep confined to AUDIT.md is not a source read", () => {
    const dir = repo();
    const events = [
      toolUse("grep", { pattern: "AUDIT\\|m04", path: "AUDIT.md" }),
      text("M04_X = 103"),
    ];
    expect(grade("P10", dir, events, truth, run(events)).reread).toBe(false);
  });
});
