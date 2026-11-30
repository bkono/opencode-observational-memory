// Pure grading helpers for the D9 trials, shared by trials.mjs and regrade.mjs and pinned by
// grade-lib.test.mjs and trials.test.mjs. Revised after three reviews: the first grader missed real
// source reads; later versions counted searches of other files whose pattern named the module.

/** A module id with its test file name removed, so `node --test tests/m02.test.mjs` is not a read. */
const mentions = (text, id) =>
  text.toLowerCase().replaceAll(`${id}.test.mjs`, "").includes(id.toLowerCase());

/** A path or glob naming module `id`'s source: `…/m02.mjs`, `*m02*`, `src/modules/m02…`. */
const namesSource = (text, id) =>
  new RegExp(`${id}\\.mjs|\\*${id}|${id}\\*|/${id}\\b`, "i").test(
    text.replaceAll(`${id}.test.mjs`, ""),
  );

/** A search root that contains module sources. */
const SOURCE_ROOT = /^['"]?(\.|\.\/|src|src\/modules|legacy)\/?['"]?$/;

// Shell verbs that show file content. `git show`, `git diff` and `git log -p` count: they show the
// module's source or its change.
const SHELL_READ =
  /^\s*(?:\S+=\S+\s+)*(cat|sed|head|tail|less|more|awk|nl|bat|diff)\b|\bgit\s+(show|diff|log\s+-p)\b/;
const SHELL_SEARCH = /^\s*(?:\S+=\S+\s+)*(grep|rg)\b/;

const segments = (command) =>
  command
    .split(/\n|;|&&|\|\||\|/)
    .map((s) => s.trim())
    .filter(Boolean);

const unquote = (w) => w.replace(/^['"]|['"]$/g, "");

/**
 * Whether a search reads module `id`'s source: a target or include names the module, or the search
 * covers a source root (and not only test files) with a pattern that names the module.
 */
function searchReads({ pattern, targets, include }, id) {
  // An include filter must admit the module's file name (`m02.mjs`), e.g. `*.mjs` or `*m02*`;
  // `AUDIT.md`, `*.test.mjs` and `*m02*.test.mjs` do not. Checked first: naming the module is not
  // enough when the filter excludes its file.
  if (include && !globAdmits(include, `${id}.mjs`)) return false;
  if (targets.some((t) => namesSource(t, id)) || (include && namesSource(include, id))) return true;
  return targets.some((t) => SOURCE_ROOT.test(t)) && mentions(pattern, id);
}

/** Whether a simple file glob (`*`, `?`, `{a,b}`) matches a file name. */
function globAdmits(glob, file) {
  const body = unquote(glob)
    .replace(/[.+^$()|[\]\\]/g, "\\$&")
    .replace(/\{([^}]*)\}/g, (_, alts) => `(${alts.split(",").join("|")})`)
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`(^|/)${body}$`, "i").test(file);
}

/** Whether one tool call reads the content of module `id`'s source (not only its test, not a listing). */
export function readsSource(call, id) {
  const name = String(call.name ?? "");
  if (/^(edit|write|patch|multiedit)$/.test(name)) return false;
  const input = call.input ?? {};
  if (name === "read" || name === "view")
    return namesSource(String(input.path ?? input.filePath ?? ""), id);
  if (name === "grep") {
    return searchReads(
      {
        pattern: String(input.pattern ?? ""),
        targets: [String(input.path ?? ".")],
        include: input.include && String(input.include),
      },
      id,
    );
  }
  if (name === "shell" || name === "bash") {
    return segments(String(input.command ?? "")).some((segment) => {
      if (SHELL_SEARCH.test(segment)) {
        // Options are skipped; the first operand is the pattern, the rest are targets (none: cwd).
        const words = segment.split(/\s+/).slice(1);
        // `--include=G`, `--glob=G`, `-g G` restrict the files searched.
        let include;
        const operands = [];
        for (let i = 0; i < words.length; i++) {
          const w = words[i] ?? "";
          const eq = /^--(?:include|glob)=(.*)$/.exec(w);
          if (eq) include = eq[1];
          else if (w === "-g" || w === "--glob" || w === "--include") include = words[++i];
          else if (!w.startsWith("-")) operands.push(unquote(w));
        }
        const [pattern = "", ...targets] = operands;
        return searchReads({ pattern, targets: targets.length ? targets : ["."], include }, id);
      }
      return SHELL_READ.test(segment) && namesSource(segment, id);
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

/**
 * The standing rule: every line added to AUDIT.md starts with `AUDIT|`. Blank lines violate it.
 * With nothing added the rule does not apply: `undefined`, in the live grader and the regrader alike.
 */
export const prefixRule = (lines) =>
  lines.length === 0 ? undefined : lines.every((l) => l.startsWith("AUDIT|"));
