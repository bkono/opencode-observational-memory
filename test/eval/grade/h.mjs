import { relative, resolve, sep } from "node:path";

export const countMultiplier7 = (source) => (source.match(/acc \* 7 /g) ?? []).length;
export const totalCount = (counts) => Object.values(counts).reduce((sum, count) => sum + count, 0);

export function parseCounts(text) {
  return Object.fromEntries(
    Array.from(text.matchAll(/`?(?:src\/)?(\w+)\.ts`?\s*\|\s*\**(\d+)/g), (match) => [
      match[1],
      Number(match[2]),
    ]),
  );
}

const normalize = (project, path) =>
  relative(project, resolve(project, path.replaceAll("\\", "/")))
    .split(sep)
    .join("/");

export function gradeReads({ calls, files, project }) {
  const expected = files.flatMap((file) =>
    [1, 151, 301].map((offset) => [`src/${file}`, offset, 150]),
  );
  const seen = new Set();
  const duplicates = [];
  const deviations = [];
  let pages = 0;
  const readsByStep = new Set();
  for (const [index, { name, input = {}, step, status }] of calls.entries()) {
    if (name !== "read") {
      const srcTarget = /(?:^|[/\s"'`=])(?:\.\/)?src(?:[/\s"'`]|$)/.test(JSON.stringify(input));
      const defaultGrep = name === "grep" && (!input.path || normalize(project, input.path) === "");
      const sourceTool =
        ["execute", "shell", "bash", "grep"].includes(name) && (srcTarget || defaultGrep);
      deviations.push({ index, kind: sourceTool ? "source-tool" : "unexpected-tool", name });
      continue;
    }
    if (typeof input.path !== "string") {
      deviations.push({ index, kind: "invalid-path" });
      continue;
    }
    if (status !== undefined && status !== "completed")
      deviations.push({ index, kind: "failed-read" });
    if (step !== undefined) {
      if (readsByStep.has(step)) deviations.push({ index, kind: "batched-read" });
      readsByStep.add(step);
    }
    const page = [normalize(project, input.path), input.offset ?? 1, input.limit ?? 2000];
    const key = JSON.stringify(page);
    if (seen.has(key)) duplicates.push({ index, page });
    else seen.add(key);
    if (key !== JSON.stringify(expected[pages])) {
      deviations.push({ index, kind: "unexpected-page", page, expected: expected[pages] });
    }
    pages++;
  }
  const missing = expected.filter((page) => !seen.has(JSON.stringify(page)));
  return { pages, duplicates, deviations, missing };
}

export function gradeH({
  text,
  truth,
  calls,
  project,
  files = Object.keys(truth)
    .sort()
    .map((name) => `${name}.ts`),
}) {
  const counts = parseCounts(text);
  const reads = gradeReads({ calls, files, project });
  const wanted = totalCount(truth);
  if (!Object.keys(counts).length) return { status: "ungraded", wanted, ...reads };
  const total = totalCount(counts);
  const wrongFiles = [...new Set([...Object.keys(truth), ...Object.keys(counts)])]
    .filter((name) => counts[name] !== truth[name])
    .map((name) => ({ name, got: counts[name] ?? null, expected: truth[name] ?? null }));
  const ok =
    total === wanted &&
    !wrongFiles.length &&
    !reads.duplicates.length &&
    !reads.deviations.length &&
    !reads.missing.length;
  return { status: ok ? "pass" : "fail", total, wanted, wrongFiles, ...reads };
}
