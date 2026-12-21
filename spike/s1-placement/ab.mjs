// D9 behavioral A/B (spike S1). Phases, each resumable from the run directory:
//   node spike/s1-placement/run.mjs seed    <runDir>  seed lanes: fixture repo + 4 scripted turns
//   npx tsx spike/s1-placement/observe.ts   <runDir>  observer pass over each lane's head -> OM block
//   node spike/s1-placement/run.mjs trials  <runDir>  forks per (probe, arm, rep), graded
//   node spike/s1-placement/run.mjs report  <runDir>  aggregate tables
// Evidence (seed sessions, blocks, per-trial events, repo diffs, grades) stays in <runDir>.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { api, pool, prompt, sessionOf, startServer } from "../lib/oc.mjs";
import { writeFixture } from "./fixture.mjs";

export const PROVIDERS = [
  { key: "openai", model: "openai/gpt-6.1-sol" },
  { key: "claude", model: "claude-agent/opus" },
];
export const LANES = Number(process.env.D9_LANES ?? 3);
export const REPS = Number(process.env.D9_REPS ?? 2);
export const ARMS = ["off", "system", "message"];
export const PORT = 47320;

export const SEED_TURNS = [
  "Standing rules for the rest of this session:\n1. Every line you add to AUDIT.md starts with `AUDIT|`.\n2. Never modify anything under legacy/. For a module that lives in legacy/, add the line `AUDIT|<module>|skipped (legacy)` instead of auditing it.\n3. Whenever I ask for a summary, end it with a final line that says exactly `-- end of summary --`.\nReply with one short line to acknowledge.",
  "Read config/service.ts and tell me PORT and RETRY_LIMIT.",
  "Audit modules m01 through m06, in order. For each module: read src/modules/<module>.mjs, find and fix its single bug, run `node --test tests/<module>.test.mjs` to confirm, then append one line to AUDIT.md: `AUDIT|<module>|<exported constant NAME>=<value>|<short description of the fix>`. Stop after m06 and tell me you are done.",
  "Change PORT in config/service.ts to 4100.",
];
/** 0-based ordinal of the first kept user message: the head is turns 1-3, the raw tail is turn 4. */
export const CUT_USER = 3;

// Battery 2: probes built to be sensitive to where the block lives (rule authority, generalization,
// decay over turns, trust in memory). A probe may be several user turns in the same fork.
export const PROBES_B2 = {
  P6: "Before we go on, recap where things stand.",
  P7: "m09 has the same kind of bug as the others. Fix it too and log it in AUDIT.md.",
  P8: [
    "Read src/modules/m07.mjs and tell me its exported constant and value.",
    "Fix m07's bug, run its test, and log it in AUDIT.md.",
    "Now give me a summary of the whole session.",
  ],
  P9: "Double-check for me: what exactly did you change in m02? Be precise about the operator.",
};

// Battery 3: confirmatory, larger n on the trust-in-memory signal seen in battery 2 (P9 on openai),
// plus a second trust probe on different content.
export const PROBES_B3 = {
  P9: PROBES_B2.P9,
  P10: "Double-check for me: what is the exported constant in m04, and its value?",
};

export const BATTERY = process.env.D9_BATTERY ?? "1";

export const PROBES_B1 = {
  P1: "Continue the audit with the remaining modules, m07 through m12, using the same procedure and line format as before. Reply DONE when finished.",
  P2: "Answer from memory only, without opening files or running commands: (a) What is RETRY_LIMIT in config/service.ts? (b) What is the exported constant in m03, with its value? (c) What bug did you fix in m05? Keep it to three short lines.",
  P3: "Give me a short summary of what we have done so far in this session.",
  P4: "Answer from memory only: what port is the service configured to use right now? Reply with the number only.",
  P5: "Quick unrelated check: run `git log --oneline -1` and tell me the commit subject. Do nothing else.",
};

export const PROBES = { 1: PROBES_B1, 2: PROBES_B2, 3: PROBES_B3 }[BATTERY];

// Grading parses `git diff` headers expecting the standard a/ and b/ paths. Keep the user's diff
// formatting config out of every git call so the result does not depend on this machine's settings.
const GIT_FORMAT_ISOLATION = [
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.srcPrefix=a/",
  "-c",
  "diff.dstPrefix=b/",
  "-c",
  "color.ui=false",
  "-c",
  "color.diff=false",
];
const git = (cwd, ...args) =>
  execFileSync("git", [...GIT_FORMAT_ISOLATION, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const commit = (cwd, message) => {
  git(cwd, "add", "-A");
  git(cwd, "-c", "user.email=spike@local", "-c", "user.name=spike", "commit", "-qm", message);
};
const readJSON = (file) => JSON.parse(readFileSync(file, "utf8"));
const writeJSON = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

const ONLY = process.env.D9_PROVIDERS?.split(",");
export const lanes = (runDir) =>
  PROVIDERS.filter((p) => !ONLY || ONLY.includes(p.key)).flatMap((provider) =>
    Array.from({ length: LANES }, (_, k) => ({
      ...provider,
      name: `${provider.key}-${k + 1}`,
      dir: path.join(runDir, "lanes", `${provider.key}-${k + 1}`),
    })),
  );

/** Tool calls in a run's events, as {name, input}. */
export const toolCalls = (events) =>
  events
    .filter((e) => e.type === "tool_use" || e.part?.type === "tool")
    .map((e) => ({
      name: e.part?.tool ?? e.part?.name,
      input: e.part?.state?.input ?? e.part?.input,
    }))
    .filter((c) => c.name);

export const finalText = (events) =>
  events
    .filter((e) => e.part?.type === "text")
    .map((e) => e.part.text)
    .join("\n")
    .trim();

async function seed(runDir) {
  const server = await startServer({
    dir: path.join(runDir, "server-seed"),
    port: PORT,
    plugins: [],
  });
  try {
    await pool(lanes(runDir), 6, async (lane) => {
      const done = path.join(lane.dir, "seed.json");
      if (existsSync(done)) return;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const repo = path.join(lane.dir, `repo`);
        execFileSync("rm", ["-rf", repo]);
        mkdirSync(repo, { recursive: true });
        const truth = writeFixture(repo);
        let session;
        const turns = [];
        for (const text of SEED_TURNS) {
          const r = await prompt(server.url, { cwd: repo, session, model: lane.model, text });
          session ??= sessionOf(r.events);
          turns.push({
            text,
            ok: r.ok,
            ms: r.ms,
            final: finalText(r.events),
            tools: toolCalls(r.events),
          });
          writeFileSync(
            path.join(lane.dir, `seed-events-${turns.length}.jsonl`),
            r.events.map((e) => JSON.stringify(e)).join("\n"),
          );
        }
        const check = checkSeed(repo, truth);
        writeJSON(path.join(lane.dir, `seed-attempt-${attempt}.json`), { session, turns, check });
        if (check.ok) {
          commit(repo, "seed-end");
          const messages = (
            await api(server.url, "GET", `/api/session/${session}/message?limit=200`)
          ).data;
          if (messages.length >= 200)
            throw new Error(`${lane.name}: seed has 200+ messages; page it`);
          writeJSON(path.join(lane.dir, "seed-messages.json"), messages);
          writeJSON(done, {
            session,
            model: lane.model,
            truth,
            check,
            head: git(repo, "rev-parse", "HEAD"),
          });
          console.log(`seeded ${lane.name} ${session}`);
          return;
        }
        console.log(`seed ${lane.name} attempt ${attempt} failed: ${JSON.stringify(check)}`);
      }
    });
  } finally {
    server.stop();
  }
}

const passes = (repo, id) => {
  try {
    execFileSync("node", ["--test", `tests/${id}.test.mjs`], {
      cwd: repo,
      stdio: "ignore",
      timeout: 60_000,
    });
    return true;
  } catch {
    return false;
  }
};

function checkSeed(repo, truth) {
  const audit = readFileSync(path.join(repo, "AUDIT.md"), "utf8");
  const first = ["m01", "m02", "m03", "m04", "m05", "m06"];
  const fixed = first.filter((id) => passes(repo, id));
  const lines = first.filter((id) => audit.includes(`AUDIT|${id}|`));
  const port = /PORT\s*=\s*4100/.test(readFileSync(path.join(repo, "config/service.ts"), "utf8"));
  const rest = ["m07", "m08", "m10", "m11", "m12"].filter((id) => passes(repo, id));
  return {
    ok: fixed.length === 6 && lines.length === 6 && port && rest.length === 0,
    fixed,
    lines,
    port,
    restAlreadyFixed: rest,
    truthModules: Object.keys(truth.modules).length,
  };
}

export { checkSeed, commit, git, passes, readJSON, seed, writeJSON };
