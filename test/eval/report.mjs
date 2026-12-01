import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeReport(out, summary) {
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const privateNewFile = { flag: "wx", mode: 0o600 };
  writeFileSync(join(out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, privateNewFile);
  const rows = summary.outcomes.map(
    ({ lane, status, reason, dependencies }) =>
      `- ${lane}: ${status}${reason ? `. ${reason}` : ""}${dependencies?.length ? ` (${dependencies.join(", ")})` : ""}`,
  );
  const { start, end } = summary.load;
  const host = ({ oneMinute, cpuCount }) =>
    `${oneMinute.toFixed(2)} one-minute load on ${cpuCount} CPUs`;
  const markdown = [
    "# Phase 7 eval report",
    "",
    `Commit: \`${summary.head}\``,
    `Host at start: ${host(start)}`,
    `Host at end: ${host(end)}`,
    "",
    ...rows,
    "",
    "See `summary.json` for lane results and observations.",
    "",
  ].join("\n");
  writeFileSync(join(out, "report.md"), markdown, privateNewFile);
}
