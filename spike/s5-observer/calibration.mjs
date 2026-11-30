// S5 calibration: provider-measured prompt tokens against OM's local o200k count of the exact
// projected request, over every D9 trial's first request. Fits measured = a + b * local per provider
// (and per arm), so b is the calibration ratio and a the harness overhead (Claude Code's own system
// prompt and tool schemas on claude-agent, OpenCode tool schemas on openai).
//   node spike/s5-observer/calibration.mjs <d9RunDir>
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getEncoding } from "js-tiktoken";

const enc = getEncoding("o200k_base");
const count = (text) => enc.encode(text, "all").length;

const partText = (p) => {
  if (!p || typeof p !== "object") return String(p ?? "");
  if (p.type === "text") return p.text ?? "";
  if (p.type === "reasoning") return p.text ?? "";
  if (p.type === "tool-call") return `${p.name ?? ""} ${JSON.stringify(p.input ?? {})}`;
  if (p.type === "tool-result") return JSON.stringify(p.result ?? p.output ?? "");
  return "";
};
const local = (request) => {
  const system = (request.system ?? []).map((s) => s.text).join("\n");
  const messages = (request.messages ?? [])
    .map((m) =>
      Array.isArray(m.content) ? m.content.map(partText).join("\n") : String(m.content ?? ""),
    )
    .join("\n");
  const instructions =
    typeof request.options?.claudeCodeInstructions === "string"
      ? request.options.claudeCodeInstructions
      : "";
  return { system: count(system), messages: count(messages), instructions: count(instructions) };
};

function fitLine(points) {
  const n = points.length;
  const mx = points.reduce((a, p) => a + p.x, 0) / n;
  const my = points.reduce((a, p) => a + p.y, 0) / n;
  const sxx = points.reduce((a, p) => a + (p.x - mx) ** 2, 0);
  const sxy = points.reduce((a, p) => a + (p.x - mx) * (p.y - my), 0);
  const b = sxx ? sxy / sxx : NaN;
  const a = my - b * mx;
  const ssr = points.reduce((s, p) => s + (p.y - (a + b * p.x)) ** 2, 0);
  const sst = points.reduce((s, p) => s + (p.y - my) ** 2, 0);
  const ratios = points.map((p) => p.y / p.x);
  const mr = ratios.reduce((s, r) => s + r, 0) / n;
  const cv = Math.sqrt(ratios.reduce((s, r) => s + (r - mr) ** 2, 0) / n) / mr;
  return {
    n,
    slope: b,
    intercept: a,
    r2: sst ? 1 - ssr / sst : NaN,
    meanRatio: mr,
    ratioCV: cv,
    xRange: [Math.min(...points.map((p) => p.x)), Math.max(...points.map((p) => p.x))],
  };
}

const runDir = path.resolve(process.argv[2] ?? "");
const out = path.join(runDir, "trial-out");
const samples = [];
for (const lane of readdirSync(path.join(runDir, "lanes"))) {
  for (const sub of ["trials", "trials-b2", "trials-b3"]) {
    const dir = path.join(runDir, "lanes", lane, sub);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
      const t = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
      const logFile = path.join(out, `context-${t.fork}.jsonl`);
      const step = t.steps?.[0];
      if (!existsSync(logFile) || !step) continue;
      const first = JSON.parse(readFileSync(logFile, "utf8").split("\n")[0]);
      const counts = local(first.request);
      const measured = step.input + step.cache.read + step.cache.write;
      samples.push({ provider: t.provider, arm: t.arm, probe: t.probe, measured, ...counts });
    }
  }
}
const result = {};
for (const provider of [...new Set(samples.map((s) => s.provider))]) {
  const rows = samples.filter((s) => s.provider === provider);
  // openai: the whole OpenCode request is what the provider sees (plus tool schemas, a constant).
  // claude-agent: Claude Code supplies its own system prompt and tools, so only the messages and the
  // instructions OpenCode passes count as local.
  const x = (s) => (provider === "claude" ? s.messages + s.instructions : s.system + s.messages);
  result[provider] = {
    all: fitLine(rows.map((s) => ({ x: x(s), y: s.measured }))),
    byArm: Object.fromEntries(
      ["off", "system", "message"].map((arm) => [
        arm,
        fitLine(rows.filter((s) => s.arm === arm).map((s) => ({ x: x(s), y: s.measured }))),
      ]),
    ),
  };
}
// Held-out check of the slope: within one trial, consecutive requests share the harness overhead,
// so the step-to-step change in provider tokens over the change in local tokens is the marginal cost
// with no intercept to fit. Only pairs whose local count grew by at least 1,000 tokens are used.
const deltas = [];
for (const lane of readdirSync(path.join(runDir, "lanes"))) {
  for (const sub of ["trials", "trials-b2", "trials-b3"]) {
    const dir = path.join(runDir, "lanes", lane, sub);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
      const t = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
      const logFile = path.join(out, `context-${t.fork}.jsonl`);
      if (!existsSync(logFile) || (t.steps ?? []).length < 2) continue;
      const records = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      if (records.length !== t.steps.length) continue; // retries or uncounted calls: skip the trial
      const xs = records.map((r) => {
        const c = local(r.request);
        return t.provider === "claude" ? c.messages + c.instructions : c.system + c.messages;
      });
      const ys = t.steps.map((s) => s.input + s.cache.read + s.cache.write);
      for (let i = 1; i < xs.length; i++) {
        const dx = xs[i] - xs[i - 1];
        const dy = ys[i] - ys[i - 1];
        if (dx >= 1000) deltas.push({ provider: t.provider, arm: t.arm, dx, dy, slope: dy / dx });
      }
    }
  }
}
const quantile = (xs, q) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};
for (const provider of Object.keys(result)) {
  const ds = deltas.filter((d) => d.provider === provider).map((d) => d.slope);
  result[provider].stepDeltas = ds.length
    ? { n: ds.length, median: quantile(ds, 0.5), p10: quantile(ds, 0.1), p90: quantile(ds, 0.9) }
    : { n: 0 };
}
writeFileSync(
  path.join(runDir, "calibration.json"),
  `${JSON.stringify({ samples: samples.length, result }, null, 2)}\n`,
);
console.log(JSON.stringify(result, null, 1));
