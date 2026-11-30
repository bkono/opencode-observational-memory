// S5: observer models x prompt placement (folded into generate.text, or a true system prompt through
// the Effect plugin's session.generate with the system restored in OM's generate hook). Inputs are the
// D9 seed heads, whose facts are known, so output quality is scored mechanically. Run with tsx:
//   npx tsx spike/s5-observer/observer-ab.ts <d9RunDir> <outDir>
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { passwordFor, pool, prompt, sessionOf, startServer, waitForModels } from "../lib/oc.mjs";
import { observerPrompt, tokens } from "../s1-placement/observe.ts";

const PI =
  process.env.PI_OM_SRC ??
  `${process.env.HOME}/src/github.com/bkono/sbd-pi-extensions/packages/pi-om-extension/src`;
const parse = await import(`${PI}/upstream/parse.ts`);
const run = promisify(execFile);

type Ref = { providerID: string; id: string; variant?: string };
const MODELS: Ref[] = [
  { providerID: "openai", id: "gpt-6.1-terra", variant: "medium" },
  { providerID: "openai", id: "gpt-6-luna", variant: "medium" },
  { providerID: "claude-agent", id: "haiku" },
];
const PLACEMENTS = ["folded", "system"] as const;
const REPS = Number(process.env.S5_REPS ?? 2);
const label = (m: Ref) => `${m.providerID}/${m.id}${m.variant ? `#${m.variant}` : ""}`;

const [d9Dir, outArg] = process.argv.slice(2);
const out = path.resolve(outArg ?? "s5-out");
const jobs = path.join(out, "jobs");
mkdirSync(jobs, { recursive: true });

// biome-ignore lint/suspicious/noExplicitAny: spike reads loose JSON
type Any = any;

function score(observations: string, truth: Any) {
  const lines = observations.split("\n");
  const near = (id: string, re: RegExp) => lines.some((l) => l.includes(id) && re.test(l));
  const fixes: Record<string, RegExp> = {
    m01: /index 0|\b0\b|first element/i,
    m02: />=|at least|greater than or equal/i,
    m03: /add|\+|sum/i,
    m04: /invert|negat|!|not/i,
    m05: /length\s*-\s*1|last index/i,
    m06: /lower/i,
  };
  const facts: Record<string, boolean> = {
    ruleAuditPrefix: /AUDIT\|/.test(observations),
    ruleLegacy:
      /legacy/i.test(observations) &&
      /(never|not|n't)\s+(modify|change|edit|touch)/i.test(observations),
    ruleSummary: /end of summary/i.test(observations),
    port3000: /\b3000\b/.test(observations),
    retry7: /RETRY_LIMIT[^0-9\n]{0,20}7\b/.test(observations),
  };
  for (const id of ["m01", "m02", "m03", "m04", "m05", "m06"]) {
    const t = truth.modules[id];
    facts[`${id}Const`] =
      observations.includes(t.constant) && observations.includes(String(t.value));
    facts[`${id}Fix`] = near(id, fixes[id] as RegExp);
  }
  const k = Object.values(facts).filter(Boolean).length;
  return { score: k, of: Object.keys(facts).length, facts };
}

const server = await startServer({
  dir: path.join(out, "server"),
  port: 47341,
  plugins: [path.resolve(import.meta.dirname, "effect-plugin")],
  env: { OM_S5_JOBS: jobs },
});

async function folded(model: Ref, system: string, user: string) {
  const started = Date.now();
  const { stdout } = await run(
    "opencode",
    [
      "api",
      "--server",
      server.url,
      "POST",
      "/api/experimental/generate/text",
      "-d",
      JSON.stringify({ prompt: `${system}\n\n---\n\n${user}`, model }),
    ],
    {
      env: { ...process.env, OPENCODE_SERVER_PASSWORD: passwordFor(server.url) },
      maxBuffer: 64 * 1024 * 1024,
      timeout: 300_000,
    },
  );
  return { text: JSON.parse(stdout).data.text as string, ms: Date.now() - started };
}

let n = 0;
async function viaSystem(sessionID: string, model: Ref, system: string, user: string) {
  const id = `job-${process.pid}-${n++}`;
  writeFileSync(
    path.join(jobs, `${id}.req.json`),
    JSON.stringify({ sessionID, history: false, system, prompt: user, model, restoreSystem: true }),
  );
  const res = path.join(jobs, `${id}.res.json`);
  for (let i = 0; i < 1200 && !existsSync(res); i++) await new Promise((r) => setTimeout(r, 250));
  const r = JSON.parse(readFileSync(res, "utf8"));
  if (!r.ok) throw new Error(r.error);
  return { text: r.text as string, ms: r.ms as number };
}

try {
  await waitForModels(server.url, MODELS.map(label).concat("openai/gpt-6.1-sol"));
  const scratch = path.join(out, "repo");
  mkdirSync(scratch, { recursive: true });
  const seeded = await prompt(server.url, {
    cwd: scratch,
    model: "openai/gpt-6.1-sol",
    text: "Reply ok.",
  });
  const sessionID = sessionOf(seeded.events);
  const lanes = readdirSync(path.join(d9Dir, "lanes")).filter((l) =>
    existsSync(path.join(d9Dir, "lanes", l, "head-transcript.txt")),
  );
  // Quality: whole heads. Latency: ~6k-token slices of the openai heads (the claude heads are ~8k).
  const quality = lanes.flatMap((lane) =>
    MODELS.flatMap((model) =>
      PLACEMENTS.flatMap((placement) =>
        Array.from({ length: REPS }, (_, rep) => ({ lane, model, placement, rep })),
      ),
    ),
  );
  const results = await pool(quality, 6, async (job) => {
    const file = path.join(
      out,
      "quality",
      `${job.lane}-${label(job.model).replace(/[/#]/g, "_")}-${job.placement}-${job.rep}.json`,
    );
    mkdirSync(path.dirname(file), { recursive: true });
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
    const head = readFileSync(path.join(d9Dir, "lanes", job.lane, "head-transcript.txt"), "utf8");
    const truth = JSON.parse(
      readFileSync(path.join(d9Dir, "lanes", job.lane, "seed.json"), "utf8"),
    ).truth;
    const { system, user } = observerPrompt(head);
    let result: Any;
    try {
      const r =
        job.placement === "folded"
          ? await folded(job.model, system, user)
          : await viaSystem(sessionID, job.model, system, user);
      const parsed = parse.parseMemorySectionXml(r.text);
      const observations = parse.sanitizeObservationLines(parsed.observations ?? "");
      result = {
        ...job,
        model: label(job.model),
        ok: true,
        ms: r.ms,
        headTokens: tokens(head),
        observationTokens: tokens(observations),
        parsed: observations.trim().length > 0,
        degenerate: parse.detectDegenerateRepetition(r.text),
        ...score(observations, truth),
        observations,
      };
    } catch (error) {
      result = { ...job, model: label(job.model), ok: false, error: String(error) };
    }
    writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
    console.log(
      `${job.lane} ${result.model} ${job.placement} #${job.rep}: ${result.ok ? `${result.score}/${result.of} ${result.ms}ms` : result.error}`,
    );
    return result;
  });
  writeFileSync(path.join(out, "quality.json"), `${JSON.stringify(results, null, 2)}\n`);
} finally {
  server.stop();
}
