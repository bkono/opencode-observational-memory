import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeReport(out, summary) {
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const privateNewFile = { flag: "wx", mode: 0o600 };
  writeFileSync(join(out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, privateNewFile);
  const rows = summary.outcomes.map(
    ({
      lane,
      status,
      reason,
      score,
      total,
      duplicateReads,
      calls,
      activations,
      servedBy,
      stub500s,
      point,
    }) => {
      const counts =
        score !== undefined
          ? ` ${score ?? "Ungraded"}/${total}. ${duplicateReads} duplicate reads, ${calls} calls, ${activations} activations.`
          : "";
      const failover = servedBy ? ` ${stub500s} stub HTTP 500s. Served by ${servedBy}.` : "";
      const sample = point
        ? ` ${point.ms.toFixed(2)} ms, ${point.rows} rows, ${point.attachmentBytes} attachment bytes.`
        : "";
      return `- ${lane}: ${status}.${reason ? ` ${reason}` : ""}${counts}${failover}${sample}`;
    },
  );
  const { start, end } = summary.load;
  const host = ({ oneMinute, cpuCount }) =>
    `${oneMinute.toFixed(2)} one-minute load on ${cpuCount} CPUs`;
  const markdown = [
    "# Phase 7 eval report",
    "",
    `Commit: \`${summary.head}\``,
    `Mode: ${summary.mode}`,
    `Preflight: ${summary.preflight.ok ? "passed" : `failed (${summary.preflight.failure.provider ?? summary.preflight.failure.status})`}`,
    `Host at start: ${host(start)}`,
    `Host at end: ${host(end)}`,
    "",
    ...rows,
    ...(summary.campaign
      ? [
          "",
          `Recall rates: ${summary.campaign.recalls.ok ? "passed" : "failed"}.`,
          ...Object.entries(summary.campaign.rules).map(
            ([provider, result]) => `RULE ${provider}: ${result.status}.`,
          ),
          ...(summary.campaign.invalidProviders.length
            ? [`Invalid OM-off controls: ${summary.campaign.invalidProviders.join(", ")}.`]
            : []),
        ]
      : []),
    "",
    "See `summary.json` for lane results and observations.",
    "",
  ].join("\n");
  writeFileSync(join(out, "report.md"), markdown, privateNewFile);
}
