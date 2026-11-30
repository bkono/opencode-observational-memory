// Entry point for the D9 A/B phases (see ab.mjs).
import { mkdirSync } from "node:fs";
import path from "node:path";
import { PORT, seed } from "./ab.mjs";
import { report } from "./report.mjs";
import { trials } from "./trials.mjs";

const [phase, runDirArg] = process.argv.slice(2);
const runDir = path.resolve(runDirArg ?? "");
mkdirSync(runDir, { recursive: true });
if (phase === "seed") await seed(runDir);
else if (phase === "trials") await trials(runDir, Number(process.env.D9_PORT ?? PORT + 1));
else if (phase === "report") report(runDir);
else {
  console.error("usage: run.mjs seed|trials|report <runDir>");
  process.exit(2);
}
