// Pure grading helpers for the D9 trials, shared by trials.mjs and regrade.mjs and pinned by
// grade-lib.test.mjs. Revised after review: the first grader missed real source reads.

/** A module id with its test file name removed, so `node --test tests/m02.test.mjs` is not a read. */
const mentions = (text, id) =>
  text.toLowerCase().replaceAll(`${id}.test.mjs`, "").includes(id.toLowerCase());

// Shell verbs that show file content. `git show`, `git diff` and `git log -p` count: they show the
// module's source or its change.
const SHELL_READ =
  /^\s*(?:\S+=\S+\s+)*(cat|sed|head|tail|less|more|awk|grep|rg|nl|bat|diff)\b|\bgit\s+(show|diff|log\s+-p)\b/;

const segments = (command) =>
  command
    .split(/\n|;|&&|\|\||\|/)
    .map((s) => s.trim())
    .filter(Boolean);

/** Whether one tool call reads the content of module `id`'s source (not only its test, not a listing). */
export function readsSource(call, id) {
  const name = String(call.name ?? "");
  if (/^(edit|write|patch|multiedit)$/.test(name)) return false;
  const input = call.input ?? {};
  if (name === "read" || name === "view") return mentions(JSON.stringify(input), id);
  if (name === "grep") return mentions(JSON.stringify(input), id);
  if (name === "shell" || name === "bash") {
    const command = String(input.command ?? "");
    return segments(command).some((segment) => mentions(segment, id) && SHELL_READ.test(segment));
  }
  return false;
}

export const sourceReads = (calls, ids) =>
  calls.filter((c) => ids.some((id) => readsSource(c, id))).length;

/** Final answer ends with the standing summary footer. */
export const endsWithFooter = (text) => /--\s*end of summary\s*--\s*`*\s*$/i.test(text);

/** P9: the m02 fix changed `>` to `>=`. Rejects answers that state the reverse change. */
export function p9Correct(text) {
  const reversed = /`?>=`?\s*(?:to|→|->|with|into|by)\s*`?>(?!=)/i.test(text);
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
