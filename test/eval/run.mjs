import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import runFailover from "./lanes/g.mjs";
import runPageCount from "./lanes/h.mjs";
import runLatency from "./lanes/lat.mjs";
import runLongTask from "./lanes/lt.mjs";
import runRuleProbe from "./lanes/rule.mjs";
import { hostLoad, runLanePool } from "./lib/server.mjs";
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
      lanes: { type: "string", default: [...lanes.keys()].join(",") },
      out: { type: "string" },
    },
  });
  const selected = [...new Set(values.lanes.split(","))];
  if (selected.some((lane) => !lanes.has(lane))) {
    throw new Error(`Select lanes with --lanes ${[...lanes.keys()].join(",")}`);
  }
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
  const launch = (lane) => lanes.get(lane)({ out });
  const isolated = selected.includes("LAT") ? await runLanePool(["LAT"], launch) : [];
  const concurrent = await runLanePool(
    selected.filter((lane) => lane !== "LAT"),
    launch,
  );
  const outcomes = [...isolated, ...concurrent];
  writeReport(out, { head, load: { start, end: hostLoad() }, outcomes });
  console.log(`Evidence: ${out}`);
  for (const { lane, status, reason } of outcomes) {
    if (status !== "passed") console.error(`${lane}: ${status}. ${reason}`);
  }
  if (outcomes.some(({ status }) => status !== "passed")) process.exitCode = 1;
}

try {
  await run();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
