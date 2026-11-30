// S5 latency on buffer-sized input: the D9 seed heads cut into ~6k-token slices at line boundaries,
// each observed once per model through generate.text (folded prompt, buffered extractors).
//   npx tsx spike/s5-observer/slices.ts <d9RunDir> <outDir>
import { execFile } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { passwordFor, pool, startServer, waitForModels } from "../lib/oc.mjs";
import { tokens } from "../s1-placement/observe.ts";

const PI =
  process.env.PI_OM_SRC ??
  `${process.env.HOME}/src/github.com/bkono/sbd-pi-extensions/packages/pi-om-extension/src`;
const prompts = await import(`${PI}/upstream/prompts.ts`);
const parse = await import(`${PI}/upstream/parse.ts`);
const run = promisify(execFile);

const MODELS = [
  { providerID: "openai", id: "gpt-6.1-terra", variant: "medium" },
  { providerID: "openai", id: "gpt-6-luna", variant: "medium" },
  { providerID: "claude-agent", id: "haiku" },
];
const label = (m: { providerID: string; id: string; variant?: string }) =>
  `${m.providerID}/${m.id}${m.variant ? `#${m.variant}` : ""}`;

const [d9Dir, outArg] = process.argv.slice(2);
const out = path.resolve(outArg ?? "s5-slices");
mkdirSync(path.join(out, "slices"), { recursive: true });

function slice(text: string, target = 6000): string[] {
  const lines = text.split("\n");
  const slices: string[] = [];
  let current: string[] = [];
  let size = 0;
  for (const line of lines) {
    const t = tokens(line);
    if (size + t > target && current.length) {
      slices.push(current.join("\n"));
      current = [];
      size = 0;
    }
    current.push(line);
    size += t;
  }
  if (size > target / 3) slices.push(current.join("\n"));
  return slices;
}

const lanes = readdirSync(path.join(d9Dir, "lanes"));
const inputs = lanes.flatMap((lane) =>
  slice(readFileSync(path.join(d9Dir, "lanes", lane, "head-transcript.txt"), "utf8")).map(
    (text, i) => ({
      id: `${lane}-${i}`,
      text,
    }),
  ),
);
const system = prompts.buildObserverSystemPrompt(
  undefined,
  prompts.withoutContinuationHints(prompts.OBSERVER_EXTRACTORS),
);
const server = await startServer({ dir: path.join(out, "server"), port: 47343, plugins: [] });
const previous: Record<string, unknown>[] = (() => {
  try {
    return JSON.parse(readFileSync(path.join(out, "slices.json"), "utf8"));
  } catch {
    return [];
  }
})();
const done = new Map(previous.filter((r) => r.ok).map((r) => [`${r.slice}|${r.model}`, r]));
try {
  await waitForModels(server.url, MODELS.map(label));
  const jobs = inputs.flatMap((input) => MODELS.map((model) => ({ input, model })));
  const results = await pool(jobs, 6, async ({ input, model }) => {
    const cached = done.get(`${input.id}|${label(model)}`);
    if (cached) return cached as never;
    const user = `## New Message History to Observe\n\n${input.text}\n\n---\n\n## Your Task\n\nExtract new observations from the message history above. Do not repeat observations that are already in the previous observations. Add your new observations in the format specified in your instructions.\n\nOutput <observations> every time.`;
    const started = Date.now();
    try {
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
          maxBuffer: 1 << 26,
          timeout: 300_000,
        },
      );
      const text = JSON.parse(stdout).data.text as string;
      const parsed = parse.parseMemorySectionXml(text);
      return {
        slice: input.id,
        sliceTokens: tokens(input.text),
        model: label(model),
        ok: true,
        ms: Date.now() - started,
        parsed: Boolean(parsed.observations?.trim()),
      };
    } catch (error) {
      return {
        slice: input.id,
        sliceTokens: tokens(input.text),
        model: label(model),
        ok: false,
        ms: Date.now() - started,
        error: String((error as { stdout?: string }).stdout ?? error).slice(0, 300),
      };
    }
  });
  writeFileSync(path.join(out, "slices.json"), `${JSON.stringify(results, null, 2)}\n`);
  const pct = (xs: number[], p: number) =>
    xs.sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(p * xs.length) - 1)];
  for (const model of MODELS.map(label)) {
    const rows = results.filter((r) => r.model === model);
    const ok = rows.filter((r) => r.ok);
    const ms = ok.map((r) => r.ms);
    console.log(
      `${model}: n=${rows.length} ok=${ok.length} parsed=${ok.filter((r) => (r as { parsed?: boolean }).parsed).length} p50=${pct([...ms], 0.5)}ms p95=${pct([...ms], 0.95)}ms`,
    );
  }
} finally {
  server.stop();
}
