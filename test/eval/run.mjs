import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import runFailover from "./lanes/g.mjs";
import runPageCount from "./lanes/h.mjs";
import runLatency from "./lanes/lat.mjs";
import runLongTask from "./lanes/lt.mjs";
import runRuleProbe from "./lanes/rule.mjs";
import { runAttempts } from "./lib/attempt.mjs";
import { writeJson } from "./lib/files.mjs";
import { generateFixture, generator } from "./lib/fixture.mjs";
import { gradeCampaign, planWaves, runWaves } from "./lib/plan.mjs";
import { runPreflight } from "./lib/preflight.mjs";
import { hostLoad } from "./lib/server.mjs";
import { writeReport } from "./report.mjs";

const lanes = new Map([
  ["LT", runLongTask],
  ["G", runFailover],
  ["H", runPageCount],
  ["RULE", runRuleProbe],
  ["LAT", runLatency],
]);

async function run() {
  const { values } = parseArgs({
    options: {
      "preflight-only": { type: "boolean" },
      smoke: { type: "boolean" },
      full: { type: "boolean" },
      out: { type: "string" },
      "seed-dir": { type: "string" },
    },
  });
  const modes = Object.entries({
    preflight: values["preflight-only"],
    smoke: values.smoke,
    full: values.full,
  })
    .filter(([, selected]) => selected)
    .map(([mode]) => mode);
  if (modes.length !== 1)
    throw new Error("Choose exactly one of --preflight-only, --smoke, or --full");
  const [mode] = modes;
  process.umask(0o077);
  const started = performance.now();
  const start = hostLoad();
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: new URL("../../", import.meta.url),
    encoding: "utf8",
  }).trim();
  const base = join(homedir(), ".local", "state", "opencode-om", "phase7");
  let out = values.out && resolve(values.out);
  if (out) {
    mkdirSync(out, { recursive: true, mode: 0o700 });
    if (readdirSync(out).length) throw new Error("Use an empty --out directory for each eval");
  } else {
    mkdirSync(base, { recursive: true, mode: 0o700 });
    out = mkdtempSync(join(base, "run-"));
  }
  console.log(`Evidence: ${out}`);
  const sampleLoad = () =>
    appendFileSync(
      join(out, "load.jsonl"),
      `${JSON.stringify({ at: Date.now(), ...hostLoad() })}\n`,
      { mode: 0o600 },
    );
  const waves = planWaves(mode);
  let fixture;
  if (waves.flat().some(({ kind }) => kind === "H" || kind === "LT")) {
    const dir = join(out, "fixture");
    fixture = { dir, ...generateFixture(dir) };
    writeJson(dir, "truth", { truth: fixture.truth, total: fixture.total, source: fixture.source });
    const copy = join(dir, "gen.py");
    copyFileSync(generator, copy);
    chmodSync(copy, 0o600);
    writeFileSync(
      join(dir, "sha256.txt"),
      `${Object.entries(fixture.sha256)
        .map(([name, hash]) => `${hash}  src/${name}`)
        .join("\n")}\n`,
      { mode: 0o600 },
    );
  }
  let preflight;
  let outcomes;
  let hold;
  sampleLoad();
  const sampler = setInterval(sampleLoad, 15_000).unref();
  try {
    preflight = await runPreflight(out);
    outcomes = await runWaves(
      preflight,
      waves,
      async (job) => {
        console.log(`Starting ${job.id}`);
        const output = await runAttempts({
          job,
          out,
          retry: mode === "full",
          run: (root) =>
            lanes.get(job.kind)({ out: root, job, fixture, seedDir: values["seed-dir"] }),
        });
        console.log(`${job.id}: ${output.status}${output.reason ? ` (${output.reason})` : ""}`);
        return output;
      },
      (results, completed) => {
        writeJson(out, "progress", { head, outcomes: completed });
        if (mode !== "full") return false;
        hold = results
          .filter(
            ({ lane, status, grades = {} }) =>
              lane.startsWith("LT-") &&
              status !== "passed" &&
              (!Object.keys(grades).length ||
                ["a", "b", "c", "d", "e", "g"].some((item) => grades[item]?.ok !== true)),
          )
          .map(({ lane }) => lane);
        return hold.length > 0;
      },
    );
  } finally {
    clearInterval(sampler);
    sampleLoad();
  }
  const campaign = mode === "full" && preflight.ok ? gradeCampaign(outcomes) : undefined;
  writeReport(out, {
    head,
    mode,
    preflight,
    load: { start, end: hostLoad() },
    outcomes,
    campaign,
    hold,
    wallMs: performance.now() - started,
  });
  if (!preflight.ok)
    console.error(`Preflight failed: ${preflight.failure.detail ?? preflight.failure.status}`);
  for (const { lane, status, reason } of outcomes) {
    if (status !== "passed") console.error(`${lane}: ${status}${reason ? `. ${reason}` : ""}`);
  }
  if (
    !preflight.ok ||
    campaign?.ok === false ||
    outcomes.some(({ status }) => status !== "passed")
  ) {
    process.exitCode = 1;
  }
}

try {
  await run();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
