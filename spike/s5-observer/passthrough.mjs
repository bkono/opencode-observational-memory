// S5a: does a promise plugin's ctx.session.generate honor `system`, `history: false` and `model`?
// The system prompt carries a codeword the user prompt never mentions; history must be absent.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { prompt, sessionOf, startServer } from "../lib/oc.mjs";

// Each run gets its own directory; earlier evidence is never removed.
const base = path.join(homedir(), ".local/state/opencode-om/spikes/s5a-passthrough");
mkdirSync(base, { recursive: true });
const dir = mkdtempSync(path.join(base, "run-"));
console.error(`evidence: ${dir}`);
const jobs = path.join(dir, "jobs");
const repo = path.join(dir, "repo");
mkdirSync(jobs, { recursive: true });
mkdirSync(repo, { recursive: true });
const server = await startServer({
  dir,
  port: 47340,
  plugins: [path.resolve(import.meta.dirname, process.env.S5_PLUGIN ?? "plugin")],
  env: { OM_S5_JOBS: jobs },
});

const call = async (id, req) => {
  writeFileSync(path.join(jobs, `${id}.req.json`), JSON.stringify(req));
  const res = path.join(jobs, `${id}.res.json`);
  for (let i = 0; i < 600 && !existsSync(res); i++) await new Promise((r) => setTimeout(r, 500));
  return JSON.parse(readFileSync(res, "utf8"));
};

try {
  const seeded = await prompt(server.url, {
    cwd: repo,
    model: "openai/gpt-6.1-sol",
    text: "Remember the session word: TEAKWOOD. Reply ok.",
  });
  const sessionID = sessionOf(seeded.events);
  const system =
    "You are a test responder. The codeword is VERMILION-9. When asked for the codeword, reply with it exactly.";
  const results = {
    passthrough: await call("passthrough", {
      sessionID,
      history: false,
      system,
      restoreSystem: true,
      model: { providerID: "openai", id: "gpt-6-luna" },
      prompt:
        "What is the codeword? Also, what session word did I ask you to remember, if any? Reply as: codeword=<x>; session=<y or none>.",
    }),
    plain: await call("plain", {
      sessionID,
      prompt:
        "What is the codeword? Also, what session word did I ask you to remember, if any? Reply as: codeword=<x>; session=<y or none>.",
    }),
  };
  const hook = readFileSync(path.join(jobs, "generate-hook.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const out = { sessionID, results, hook };
  writeFileSync(path.join(dir, "result.json"), `${JSON.stringify(out, null, 2)}\n`);
  console.log(JSON.stringify(out, null, 1));
} finally {
  server.stop();
}
