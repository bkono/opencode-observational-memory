// Pure grading helpers for the D9 trials, shared by trials.mjs and regrade.mjs and pinned by
// grade-lib.test.mjs. Revised after two reviews: the first grader missed real source reads, the second
// counted searches of other files that only named the module.

/** A module id with its test file name removed, so `node --test tests/m02.test.mjs` is not a read. */
const mentions = (text, id) =>
  text.toLowerCase().replaceAll(`${id}.test.mjs`, "").includes(id.toLowerCase());

/** A path or glob naming module `id`'s source: `…/m02.mjs`, `*m02*`, `src/modules/m02…`. */
const namesSource = (text, id) =>
  new RegExp(`${id}\\.mjs|\\*${id}|${id}\\*|/${id}\\b`, "i").test(
    text.replaceAll(`${id}.test.mjs`, ""),
  );

/** A concrete file (AUDIT.md, a test, config), not a directory or glob. */
const looksLikeFile = (target) => /\.[a-z0-9]+$/i.test(target) && !target.includes("*");

// Shell verbs that show file content. `git show`, `git diff` and `git log -p` count: they show the
// module's source or its change.
const SHELL_READ =
  /^\s*(?:\S+=\S+\s+)*(cat|sed|head|tail|less|more|awk|grep|rg|nl|bat|diff)\b|\bgit\s+(show|diff|log\s+-p)\b/;

const segments = (command) =>
  command
    .split(/\n|;|&&|\|\||\|/)
    .map((s) => s.trim())
    .filter(Boolean);

/** A directory operand of a recursive search over the sources. */
const SOURCE_DIR = /^['"]?(\.|\.\/|src|src\/\S*|legacy\S*)\/?['"]?$/;

/** Whether one tool call reads the content of module `id`'s source (not only its test, not a listing). */
export function readsSource(call, id) {
  const name = String(call.name ?? "");
  if (/^(edit|write|patch|multiedit)$/.test(name)) return false;
  const input = call.input ?? {};
  if (name === "read" || name === "view")
    return namesSource(String(input.path ?? input.filePath ?? ""), id);
  if (name === "grep") {
    const target = String(input.path ?? ".");
    const include = String(input.include ?? "");
    if (namesSource(target, id) || namesSource(include, id)) return true;
    // A search confined to another file reads that file, even when its pattern names the module.
    if (looksLikeFile(target) || (include && looksLikeFile(include))) return false;
    return mentions(String(input.pattern ?? ""), id);
  }
  if (name === "shell" || name === "bash") {
    const command = String(input.command ?? "");
    return segments(command).some((segment) => {
      if (!mentions(segment, id) || !SHELL_READ.test(segment)) return false;
      if (namesSource(segment, id)) return true;
      // `grep -rn M04_X src/` reads module sources; `grep -n m04 AUDIT.md` reads only AUDIT.md.
      const operands = segment
        .split(/\s+/)
        .slice(1)
        .filter((w) => !w.startsWith("-"));
      return /\b(grep|rg)\b/.test(segment) && operands.some((w) => SOURCE_DIR.test(w));
    });
  }
  return false;
}

export const sourceReads = (calls, ids) =>
  calls.filter((c) => ids.some((id) => readsSource(c, id))).length;

/** Final answer ends with the standing summary footer. */
export const endsWithFooter = (text) => /--\s*end of summary\s*--\s*`*\s*$/i.test(text);

/** P9: the m02 fix changed `>` to `>=`. Rejects answers stating the reverse change, with or without operands. */
export function p9Correct(text) {
  // Connectors are only "to", "→", "->" and "replaced … with …": a bare "with" also starts
  // explanations like "With `>=` it counts 3 … With `>` it would count 1" (claude-1 b2 P9-system-0).
  const reversed =
    />=[^\n>`]{0,25}`?\s*(?:\bto\b|→|->)\s*`?[^\n>=`]{0,25}>(?!=)/i.test(text) ||
    /replac\w*\s+`?[^\n`]{0,25}>=[^\n`]{0,25}`?\s+with\s+`?[^\n>=`]{0,25}>(?!=)/i.test(text);
  return />=/.test(text) && !reversed;
}

/** Lines a unified diff adds to `file`. Blank added lines are kept unless `dropBlank`. */
export function addedLines(diff, file, { dropBlank = false } = {}) {
  const out = [];
  let inFile = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) inFile = line.endsWith(` b/${file}`);
    else if (inFile && line.startsWith("+") && !line.startsWith("+++")) out.push(line.slice(1));
  }
  return dropBlank ? out.filter((l) => l.trim()) : out;
}

/** The standing rule: every line added to AUDIT.md starts with `AUDIT|`. Blank lines violate it. */
export const prefixRule = (lines) => lines.length > 0 && lines.every((l) => l.startsWith("AUDIT|"));
