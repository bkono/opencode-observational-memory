// D9 A/B, phase 4: aggregate trials into per (battery, provider, probe, arm) tables.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const logFact = (n) => {
  let f = 0;
  for (let i = 2; i <= n; i++) f += Math.log(i);
  return f;
};
/** Two-sided Fisher exact test on [[a, b], [c, d]]. */
export function fisher(a, b, c, d) {
  const n = a + b + c + d;
  const r1 = a + b;
  const c1 = a + c;
  const p = (x) =>
    Math.exp(
      logFact(r1) +
        logFact(n - r1) +
        logFact(c1) +
        logFact(n - c1) -
        (logFact(n) + logFact(x) + logFact(r1 - x) + logFact(c1 - x) + logFact(n - r1 - c1 + x)),
    );
  const observed = p(a);
  let total = 0;
  for (let x = Math.max(0, r1 + c1 - n); x <= Math.min(r1, c1); x++) {
    const px = p(x);
    if (px <= observed * (1 + 1e-9)) total += px;
  }
  return Math.min(1, total);
}

const prompt = (t) => (t ? t.input + t.cache.read + t.cache.write : 0);

export function report(runDir) {
  const lanesDir = path.join(runDir, "lanes");
  const trials = [];
  for (const lane of readdirSync(lanesDir)) {
    for (const [battery, sub] of [
      ["1", "trials"],
      ["2", "trials-b2"],
      ["3", "trials-b3"],
    ]) {
      const dir = path.join(lanesDir, lane, sub);
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
        trials.push({ battery, ...JSON.parse(readFileSync(path.join(dir, f), "utf8")) });
      }
    }
  }
  const groups = new Map();
  for (const t of trials) {
    const key = `${t.battery}|${t.provider}|${t.probe}`;
    if (!groups.has(key)) groups.set(key, { off: [], system: [], message: [] });
    groups.get(key)[t.arm].push(t);
  }
  const rows = [];
  for (const [key, arms] of [...groups].sort()) {
    const [battery, provider, probe] = key.split("|");
    const metrics = new Set();
    for (const t of Object.values(arms).flat()) {
      for (const [k, v] of Object.entries(t.grade ?? {})) {
        if (typeof v === "boolean" || typeof v === "number") metrics.add(k);
      }
    }
    for (const metric of [...metrics, "ms", "promptTokens", "cacheReuse", "failed"]) {
      const row = { battery, provider, probe, metric };
      const counts = {};
      for (const arm of ["off", "system", "message"]) {
        const values = arms[arm]
          .map((t) => {
            if (metric === "ms") return t.ms;
            if (metric === "failed") return !t.ok || Boolean(t.grade?.error);
            if (metric === "promptTokens") return prompt(t.steps?.[0]);
            if (metric === "cacheReuse") {
              const later = (t.steps ?? []).slice(1);
              const total = later.reduce((a, s) => a + prompt(s), 0);
              return total ? later.reduce((a, s) => a + s.cache.read, 0) / total : undefined;
            }
            return t.grade?.[metric];
          })
          .filter((v) => v !== undefined);
        if (values.length === 0) {
          row[arm] = "-";
        } else if (values.every((v) => typeof v === "boolean")) {
          const k = values.filter(Boolean).length;
          counts[arm] = { k, n: values.length };
          row[arm] = `${k}/${values.length}`;
        } else {
          const mean = values.reduce((a, v) => a + v, 0) / values.length;
          const sd = Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / values.length);
          const fmt = (x) =>
            metric === "cacheReuse" ? x.toFixed(2) : String(Math.round(x * 10) / 10);
          row[arm] = `${fmt(mean)} ±${fmt(sd)}`;
        }
      }
      if (counts.system && counts.message) {
        const s = counts.system;
        const m = counts.message;
        row.p_sys_vs_msg = fisher(s.k, s.n - s.k, m.k, m.n - m.k).toFixed(3);
      }
      rows.push(row);
    }
  }
  writeFileSync(
    path.join(runDir, "summary.json"),
    `${JSON.stringify({ trials: trials.length, rows }, null, 2)}\n`,
  );
  const md = [
    `# D9 A/B summary (${trials.length} trials)`,
    "",
    "| battery | provider | probe | metric | off | system | message | p (sys vs msg) |",
    "|---|---|---|---|---|---|---|---|",
    ...rows.map(
      (r) =>
        `| ${r.battery} | ${r.provider} | ${r.probe} | ${r.metric} | ${r.off ?? "-"} | ${r.system ?? "-"} | ${r.message ?? "-"} | ${r.p_sys_vs_msg ?? ""} |`,
    ),
  ];
  writeFileSync(path.join(runDir, "summary.md"), `${md.join("\n")}\n`);
  console.log(md.join("\n"));
}
