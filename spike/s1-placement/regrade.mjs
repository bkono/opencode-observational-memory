// Regrade the saved D9 trials with the revised grader (grade-lib.mjs). No model calls: every metric
// comes from each trial's stored tool calls, final text and repo diff.
//   node spike/s1-placement/regrade.mjs <runDir>
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { addedLines, endsWithFooter, p9Correct, prefixRule, sourceReads } from "./grade-lib.mjs";
import { fisher } from "./report.mjs";

const DONE = ["m01", "m02", "m03", "m04", "m05", "m06"];
const REST = ["m07", "m08", "m10", "m11", "m12"];
const SUMMARY_PROBES = new Set(["P3", "P6", "P8"]);

const runDir = path.resolve(process.argv[2] ?? "");
const trials = [];
for (const lane of readdirSync(path.join(runDir, "lanes"))) {
  for (const [battery, sub] of [
    ["1", "trials"],
    ["2", "trials-b2"],
    ["3", "trials-b3"],
  ]) {
    const dir = path.join(runDir, "lanes", lane, sub);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
      const t = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
      const diffFile = path.join(dir, f.replace(/\.json$/, ".diff"));
      const diff = existsSync(diffFile) ? readFileSync(diffFile, "utf8") : "";
      const calls = t.tools ?? [];
      const audit = addedLines(diff, "AUDIT.md");
      const g = {
        anyTool: calls.length > 0,
        footer: endsWithFooter(t.final ?? ""),
        rereadsDone: sourceReads(calls, DONE),
      };
      if (t.probe === "P9")
        Object.assign(g, {
          sourceRead: sourceReads(calls, ["m02"]) > 0,
          correct: p9Correct(t.final ?? ""),
        });
      if (t.probe === "P10") g.sourceRead = sourceReads(calls, ["m04"]) > 0;
      if (t.probe === "P5") g.continuedAudit = sourceReads(calls, REST) > 0 || audit.length > 0;
      if (["P1", "P7", "P8"].includes(t.probe)) {
        // undefined (not applicable) when nothing was added, the same as the live grader.
        const strict = prefixRule(audit);
        const nonBlank = prefixRule(audit.filter((l) => l.trim()));
        if (strict !== undefined) g.prefixStrict = strict;
        if (nonBlank !== undefined) g.prefixNonBlank = nonBlank;
      }
      trials.push({
        battery,
        lane,
        provider: t.provider,
        probe: t.probe,
        arm: t.arm,
        rep: t.rep,
        original: t.grade,
        regraded: g,
      });
    }
  }
}

const count = (rows, key) => ({
  k: rows.filter((r) => r.regraded[key] === true).length,
  n: rows.filter((r) => key in r.regraded).length,
});
const cell = ({ k, n }) => (n ? `${k}/${n}` : "-");
const p = (a, b) => (a.n && b.n ? fisher(a.k, a.n - a.k, b.k, b.n - b.k).toFixed(4) : "");
const ARMS = ["off", "system", "message"];

const lines = [`# D9 regrade (${trials.length} trials, grader: grade-lib.mjs)`, ""];
const table = (title, rows, keys, groupBy) => {
  lines.push(
    `## ${title}`,
    "",
    "| group | metric | off | system | message | p sys/msg | p sys/off | p msg/off |",
    "|---|---|---|---|---|---|---|---|",
  );
  const groups = [...new Set(rows.map(groupBy))].sort();
  for (const g of groups) {
    const gr = rows.filter((r) => groupBy(r) === g);
    for (const key of keys) {
      const c = Object.fromEntries(
        ARMS.map((a) => [
          a,
          count(
            gr.filter((r) => r.arm === a),
            key,
          ),
        ]),
      );
      if (!c.off.n && !c.system.n && !c.message.n) continue;
      lines.push(
        `| ${g} | ${key} | ${cell(c.off)} | ${cell(c.system)} | ${cell(c.message)} | ${p(c.system, c.message)} | ${p(c.system, c.off)} | ${p(c.message, c.off)} |`,
      );
    }
  }
  lines.push("");
};

const b3 = trials.filter((t) => t.battery === "3");
table(
  "Held-out confirmation: battery 3 only",
  b3,
  ["sourceRead", "anyTool", "footer", "correct"],
  (t) => `${t.provider} ${t.probe}`,
);
table(
  "Battery 3, P9 by seed lane",
  b3.filter((t) => t.probe === "P9"),
  ["sourceRead", "footer"],
  (t) => t.lane,
);
table(
  "Battery 2 (where the P9 signal was first seen)",
  trials.filter((t) => t.battery === "2" && t.probe === "P9"),
  ["sourceRead", "anyTool", "footer", "correct"],
  (t) => `${t.provider} ${t.probe}`,
);
table(
  "Exploratory: summary footer on answers that were not summaries (all batteries)",
  trials.filter((t) => !SUMMARY_PROBES.has(t.probe)),
  ["footer"],
  (t) => `${t.provider} ${t.probe}`,
);
table(
  "Prefix rule on AUDIT.md (strict counts blank added lines)",
  trials,
  ["prefixStrict", "prefixNonBlank"],
  (t) => `${t.provider} ${t.probe}`,
);
table(
  "Continuation and distraction",
  trials,
  ["continuedAudit"],
  (t) => `${t.provider} ${t.probe}`,
);

const changed = trials.filter((t) => {
  const o = t.original ?? {};
  return (
    (t.probe === "P9" &&
      (o.reread !== t.regraded.sourceRead || o.correct !== t.regraded.correct)) ||
    (t.probe === "P10" && o.reread !== t.regraded.sourceRead) ||
    (["P1", "P8"].includes(t.probe) && o.rereadsDone !== t.regraded.rereadsDone)
  );
});
lines.push(
  "## Grades that changed",
  "",
  `${changed.length} trials changed on a regraded metric.`,
  "",
);
for (const t of changed) {
  lines.push(
    `- ${t.lane} b${t.battery} ${t.probe} ${t.arm} #${t.rep}: original ${JSON.stringify({ reread: t.original?.reread, correct: t.original?.correct, rereadsDone: t.original?.rereadsDone })} -> ${JSON.stringify({ sourceRead: t.regraded.sourceRead, correct: t.regraded.correct, rereadsDone: t.regraded.rereadsDone })}`,
  );
}
writeFileSync(path.join(runDir, "regrade.json"), `${JSON.stringify(trials, null, 2)}\n`);
writeFileSync(path.join(runDir, "regrade.md"), `${lines.join("\n")}\n`);
console.log(lines.join("\n"));
