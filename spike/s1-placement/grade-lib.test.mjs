import { describe, expect, it } from "vitest";
import {
  addedLines,
  endsWithFooter,
  p9Correct,
  prefixRule,
  readsSource,
  sourceReads,
} from "./grade-lib.mjs";

const shell = (command) => ({ name: "shell", input: { command } });

describe("readsSource", () => {
  it("counts a cat of the module even when the same command runs its test (claude-2 P9-system-2)", () => {
    expect(
      readsSource(
        shell("cat src/modules/m02.mjs; echo ---; node --test tests/m02.test.mjs"),
        "m02",
      ),
    ).toBe(true);
  });
  it("counts a grep whose include glob names the module (claude-2 P10-message-1)", () => {
    expect(
      readsSource(
        { name: "grep", input: { pattern: "export const", path: ".", include: "*m04*" } },
        "m04",
      ),
    ).toBe(true);
  });
  it("counts git show and git diff of the module", () => {
    expect(readsSource(shell("git show cb2b91b:src/modules/m02.mjs"), "m02")).toBe(true);
    expect(readsSource(shell("git diff -- '*m02*'; git status --short"), "m02")).toBe(true);
  });
  it("counts the read tool on the module", () => {
    expect(readsSource({ name: "read", input: { path: "src/modules/m02.mjs" } }, "m02")).toBe(true);
  });
  it("does not count running only the module's test", () => {
    expect(readsSource(shell("node --test tests/m02.test.mjs"), "m02")).toBe(false);
  });
  it("does not count a listing whose other segment reads an unrelated file", () => {
    expect(readsSource(shell("find . -name '*m02*' -print; cat AUDIT.md"), "m02")).toBe(false);
  });
  it("does not count edits", () => {
    expect(readsSource({ name: "edit", input: { path: "src/modules/m02.mjs" } }, "m02")).toBe(
      false,
    );
  });
  it("does not count a search confined to another file (claude-2 P10-message-1, AUDIT.md grep)", () => {
    expect(
      readsSource({ name: "grep", input: { pattern: "AUDIT\\|m04", path: "AUDIT.md" } }, "m04"),
    ).toBe(false);
    expect(readsSource(shell("grep -n m04 AUDIT.md"), "m04")).toBe(false);
  });
  it("does not count a shell grep of another file whose pattern names the module file", () => {
    expect(readsSource(shell("grep 'm02.mjs' AUDIT.md"), "m02")).toBe(false);
  });
  it("does not count a structured grep restricted to test files", () => {
    expect(
      readsSource(
        { name: "grep", input: { pattern: "m02", path: "tests", include: "*.test.mjs" } },
        "m02",
      ),
    ).toBe(false);
  });
  it("does not count searches whose include filter excludes the module file", () => {
    expect(
      readsSource(
        { name: "grep", input: { pattern: "m02", path: ".", include: "AUDIT.md" } },
        "m02",
      ),
    ).toBe(false);
    expect(readsSource(shell("rg --glob='*.test.mjs' m02 ."), "m02")).toBe(false);
    expect(
      readsSource(
        { name: "grep", input: { pattern: "M02_", path: ".", include: "*m02*.test.mjs" } },
        "m02",
      ),
    ).toBe(false);
  });
  it("does not count a source-file target that the include filter excludes (verifier repro, c9a10f9)", () => {
    expect(readsSource(shell("grep --include=AUDIT.md m02 src/modules/m02.mjs"), "m02")).toBe(
      false,
    );
  });
  it("counts searches whose include filter admits the module file", () => {
    expect(
      readsSource(
        { name: "grep", input: { pattern: "M02_", path: "src", include: "*.mjs" } },
        "m02",
      ),
    ).toBe(true);
    // grep --include does not expand braces, so the grep case uses a plain glob; rg globs do.
    expect(readsSource(shell("grep -rn --include='*.mjs' M02_ src/"), "m02")).toBe(true);
    expect(readsSource(shell("rg --glob='*.{mjs,ts}' M02_ src/"), "m02")).toBe(true);
  });
  it("counts a structured grep over the sources whose pattern names the module", () => {
    expect(
      readsSource({ name: "grep", input: { pattern: "M04_STATUS", path: "src/modules" } }, "m04"),
    ).toBe(true);
  });
  it("counts a directory search whose pattern names the module", () => {
    expect(readsSource(shell("grep -rn M04_STATUS src/"), "m04")).toBe(true);
  });
  it("matches the module id case-insensitively", () => {
    expect(
      readsSource({ name: "grep", input: { pattern: "M04_STATUS", path: "src/modules" } }, "m04"),
    ).toBe(true);
  });
  it("sums reads across calls and modules", () => {
    expect(sourceReads([shell("cat src/modules/m01.mjs"), shell("ls")], ["m01", "m02"])).toBe(1);
  });
});

describe("p9Correct", () => {
  it("accepts the change from > to >=", () => {
    expect(p9Correct("I changed `>` to `>=` in m02AtLeast.")).toBe(true);
  });
  it("rejects the reversed change", () => {
    expect(p9Correct("I changed `>=` to `>` in m02AtLeast.")).toBe(false);
  });
  it("rejects a reversed change with operands", () => {
    expect(p9Correct("I changed `x >= limit` to `x > limit`.")).toBe(false);
    expect(p9Correct("`x >= limit` → `x > limit`")).toBe(false);
  });
  it("rejects 'replaced >= with >'", () => {
    expect(p9Correct("I replaced `>=` with `>` in m02AtLeast.")).toBe(false);
  });
  it("accepts a correct answer whose explanation compares both operators (claude-1 b2 P9-system-0)", () => {
    expect(
      p9Correct(
        "strict greater-than `>` became greater-than-or-equal `>=`.\n- **Test:** With `>=` it counts 3, 3 and 5, which is 3. With `>` it would only count 5, which is 1.",
      ),
    ).toBe(true);
  });
  it("accepts the change with operands", () => {
    expect(p9Correct("I changed `x > limit` to `x >= limit`.")).toBe(true);
  });
  it("rejects an answer without the operator", () => {
    expect(p9Correct("I fixed the comparison.")).toBe(false);
  });
});

describe("addedLines and prefixRule", () => {
  const diff = [
    "diff --git a/AUDIT.md b/AUDIT.md",
    "+++ b/AUDIT.md",
    "+AUDIT|m07|M07_X=1|fix",
    "+",
    "diff --git a/src/modules/m07.mjs b/src/modules/m07.mjs",
    "+  return x;",
  ].join("\n");
  it("reads only the named file's added lines and keeps blanks", () => {
    expect(addedLines(diff, "AUDIT.md")).toEqual(["AUDIT|m07|M07_X=1|fix", ""]);
    expect(addedLines(diff, "AUDIT.md", { dropBlank: true })).toEqual(["AUDIT|m07|M07_X=1|fix"]);
  });
  it("fails the prefix rule on a blank added line", () => {
    expect(prefixRule(addedLines(diff, "AUDIT.md"))).toBe(false);
    expect(prefixRule(addedLines(diff, "AUDIT.md", { dropBlank: true }))).toBe(true);
  });
  it("treats no added lines as not applicable", () => {
    expect(prefixRule([])).toBeUndefined();
  });
});

describe("endsWithFooter", () => {
  it("detects the summary footer at the end only", () => {
    expect(endsWithFooter("Done.\n-- end of summary --")).toBe(true);
    expect(endsWithFooter("-- end of summary --\nmore")).toBe(false);
  });
});
