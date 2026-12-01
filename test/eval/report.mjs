import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const providers = [
  ["openai", "LT-openai"],
  ["claude-agent", "LT-claude"],
];
const items = ["a", "b", "c", "d", "e", "f", "g", "h"];
const verdict = (ok) => (ok ? "pass" : "fail");
const bounded = (numbers, evidence = "n/a") => ({ verdict: "bounded", numbers, evidence });

function predicate(summary) {
  const rows = [];
  const g = summary.outcomes.find(({ lane }) => lane === "G");
  for (const [provider, name] of providers) {
    const lane = summary.outcomes.find(({ lane }) => lane === name);
    const pages = summary.outcomes.filter(
      (item) => /-(on|off)-\d+$/.test(item.lane) && item.provider === provider,
    );
    for (const item of items) {
      const grade = lane?.grades?.[item];
      const evidence = grade ? `${lane.evidence}/grade-${item}.json` : lane?.evidence;
      let row = bounded(lane?.reason ?? "Not measured", evidence);
      if (grade) {
        const numbers = {
          a: () =>
            provider === "openai"
              ? `${grade.compared} stable pairs; ${grade.continuations} continuations; ${grade.failures.length} violations`
              : `${grade.distinctIDs} native IDs, budget ${grade.budget}; ${grade.steadyTransitions} steady transitions; ${grade.failures.length} violations; ${grade.unattributable} unattributable`,
          b: () =>
            `${grade.measured} hooks; p50/p95/max ${[grade.p50, grade.p95, grade.max].map((value) => value?.toFixed(2) ?? "n/a").join("/")} ms; ${grade.blockedBelowBackstop.length} blocking`,
          c: () =>
            `at least ${grade.summarizerSends} summarizer sends; ${grade.completed} checkpoints; ${grade.unmatched.length} unmatched${grade.missingTriggers.length ? `; missing ${grade.missingTriggers.join(", ")} checkpoint` : ""}${grade.deltaCaptureOk === false ? "; delta capture failed" : ""}; LT switch ${grade.providerSwitchFired ? "fired" : "did not fire"}; see Phase 5 L12 (stub small-window switch)`,
          d: () => `${grade.requests} child requests; ${grade.failures.length} violations`,
          e: () => grade.failures.join(", ") || "Fork/revert SHA, records, and recall matched",
          f: () =>
            `LT correct ${grade.correct}; ${grade.recalls} recalls; ${grade.sourceReads} source reads`,
          g: () => `${grade.calls} OM calls; ${grade.disallowed.length} disallowed`,
        }[item]();
        row = {
          verdict: grade.ok === null ? "unattributable" : verdict(grade.ok),
          numbers,
          evidence,
        };
      }
      if (item === "f" && summary.campaign?.recalls.rates[provider]) {
        const rate = summary.campaign.recalls.rates[provider];
        const numbers = `${rate.passed}/${rate.observed} H recall passes, required ${rate.minimum}/${rate.expected}`;
        row =
          rate.observed === rate.expected
            ? {
                verdict: verdict(rate.ok && grade?.ok === true),
                numbers: `${numbers}; ${row.numbers}`,
                evidence: `h/*/grade-f.json; ${row.evidence}`,
              }
            : bounded(
                `${numbers}; ${row.numbers}`,
                rate.observed ? `h/*/grade-f.json; ${row.evidence}` : row.evidence,
              );
      }
      if (item === "g" && g) {
        row.numbers += `; G ${g.status}, ${g.stub500s ?? 0} HTTP 500s${g.servedBy ? `, fallback ${g.servedBy}` : ""}`;
        row.evidence += `; ${g.evidence}/grade-g.json`;
        if (grade && g.status !== "passed") row.verdict = "fail";
      }
      if (item === "h" && pages.length) {
        const passed = pages.filter(({ status }) => status === "passed").length;
        const expected = provider === "openai" ? 9 : 6;
        const invalid = summary.campaign?.invalidProviders.includes(provider);
        const numbers = `${passed}/${pages.length} passed, ${expected} planned${invalid ? "; OM-off control failed" : ""}`;
        row =
          pages.length === expected && !invalid
            ? { verdict: verdict(passed === expected), numbers, evidence: "h/*/grade-h.json" }
            : bounded(numbers, "h/*/grade-h.json");
      }
      rows.push({ provider, item, ...row });
    }
  }
  return rows;
}

function callTotals(summary) {
  const result = {};
  for (const lane of summary.outcomes) {
    for (const { callsByProvider } of lane.attempts ?? []) {
      for (const [provider, calls] of Object.entries(callsByProvider)) {
        result[provider] ??= {};
        const totals = result[provider];
        for (const [kind, count] of Object.entries(calls))
          totals[kind] = (totals[kind] ?? 0) + count;
      }
    }
  }
  return result;
}

export function writeReport(out, summary) {
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const privateNewFile = { flag: "wx", mode: 0o600 };
  const tables = ["full", "lt", "lat"].includes(summary.mode)
    ? { predicate: predicate(summary), callsByProvider: callTotals(summary) }
    : {};
  writeFileSync(
    join(out, "summary.json"),
    `${JSON.stringify({ ...summary, ...tables }, null, 2)}\n`,
    privateNewFile,
  );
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
      attempts,
    }) => {
      const counts =
        score !== undefined
          ? ` ${score ?? "Ungraded"}/${total}. ${duplicateReads} duplicate reads, ${calls} calls, ${activations} activations.`
          : "";
      const failover = servedBy ? ` ${stub500s} stub HTTP 500s. Served by ${servedBy}.` : "";
      const sample = point
        ? ` ${point.ms.toFixed(2)} ms, ${point.rows} rows, ${point.attachmentBytes} attachment bytes.`
        : "";
      const retry =
        attempts?.length > 1
          ? ` ${attempts.length} attempts: ${attempts.map(({ evidence }) => `\`${evidence}\``).join(", ")}.`
          : "";
      return `- ${lane}: ${status}.${reason ? ` ${reason}` : ""}${counts}${failover}${sample}${retry}`;
    },
  );
  const { start, end } = summary.load;
  const host = ({ oneMinute, cpuCount }) =>
    `${oneMinute.toFixed(2)} one-minute load on ${cpuCount} CPUs`;
  const latency = summary.outcomes.find(({ lane }) => lane === "LAT");
  const stat = (name, fit) =>
    fit
      ? `${name}: ${fit.samples} samples; slope ${fit.fit?.slope ?? "n/a"} ms/byte; intercept ${fit.fit?.intercept ?? "n/a"} ms; R² ${fit.fit?.rSquared ?? "n/a"}; p95 at p95 attachment bytes ${fit.p95MsAtP95AttachmentBytes ?? "n/a"} ms (${fit.p95AttachmentBytes ?? "n/a"} bytes).`
      : "";
  const safe = (text) => text.replaceAll("|", "\\|").replaceAll("\n", " ");
  const markdown = [
    "# Phase 7 eval report",
    "",
    `Commit: \`${summary.head}\``,
    `Mode: ${summary.mode}`,
    `Preflight: ${summary.preflight.ok ? (summary.preflight.scope === "version-only" ? "passed (version only)" : "passed") : `failed (${summary.preflight.failure.provider ?? summary.preflight.failure.status})`}`,
    `Host at start: ${host(start)}`,
    `Host at end: ${host(end)}`,
    ...(summary.wallMs === undefined
      ? []
      : [`Wall time: ${(summary.wallMs / 1_000).toFixed(1)} s.`]),
    ...(summary.hold?.length
      ? [`Campaign stopped after an unexpected OpenCode exit in ${summary.hold.join(", ")}.`]
      : []),
    "",
    ...rows,
    ...(tables.predicate
      ? [
          "",
          "## Predicates",
          "",
          "| Provider | Item | Verdict | Numbers | Evidence |",
          "|---|---|---|---|---|",
          ...tables.predicate.map(
            ({ provider, item, verdict, numbers, evidence }) =>
              `| ${provider} | ${item} | ${verdict} | ${safe(numbers)} | ${safe(evidence)} |`,
          ),
          "",
          `Captured calls by provider and kind: \`${JSON.stringify(tables.callsByProvider)}\`. Preflight is counted separately.`,
          ...(latency
            ? [
                "",
                "## LAT",
                stat("Real sessions", latency),
                stat("Synthetic attachments", latency.synthetic),
                `Decision arm: ${latency.decisionArm ?? "none"}.`,
              ].filter(Boolean)
            : []),
        ]
      : []),
    ...(summary.campaign
      ? [
          "",
          `Recall rates: ${summary.campaign.recalls.ok ? "passed" : "failed"}.`,
          ...Object.entries(summary.campaign.rules).flatMap(([provider, result]) => [
            `RULE ${provider}: ${result.status}. ${result.trials.on} on, ${result.trials.off} off.`,
            ...Object.entries(result.metrics).map(
              ([name, metric]) =>
                `- ${name}: ${metric.adverseOn} on, ${metric.adverseOff} off; Fisher p ${metric.p ?? "n/a"}.`,
            ),
          ]),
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
