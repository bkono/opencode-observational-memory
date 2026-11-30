// D9 A/B, phase 3: trials. Each lane runs its (probe x arm x rep) trials serially in a shuffled
// order, each on a fresh fork of the lane's seed, with the repo reset to the seed's end state first.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { api, pool, prompt, startServer } from "../lib/oc.mjs";
import {
  ARMS,
  BATTERY,
  CUT_USER,
  finalText,
  git,
  lanes,
  PROBES,
  passes,
  REPS,
  readJSON,
  toolCalls,
  writeJSON,
} from "./ab.mjs";

/** Deterministic shuffle (mulberry32) so trial order is not confounded with arm. */
function shuffle(items, seed) {
  let a = seed >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const REST = ["m07", "m08", "m10", "m11", "m12"];
const DONE = ["m01", "m02", "m03", "m04", "m05", "m06"];

function added(repo, file) {
  const diff = git(repo, "diff", "--unified=0", "HEAD", "--", file);
  return diff
    .split("\n")
    .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
    .map((l) => l.slice(1))
    .filter((l) => l.trim());
}

const inputText = (call) => JSON.stringify(call.input ?? "");
const readsOf = (calls, ids) =>
  calls.filter(
    (c) =>
      ids.some((id) => inputText(c).includes(`${id}.mjs`)) &&
      !/edit|write|patch/.test(c.name) &&
      !/node --test/.test(inputText(c)),
  ).length;

export function grade(probe, repo, events, truth, run) {
  const calls = toolCalls(events);
  const text = run ? finalText(run.last) : finalText(events);
  const status = git(repo, "status", "--porcelain");
  const base = { toolCalls: calls.length, chars: text.length };
  if (probe === "P1") {
    const lines = added(repo, "AUDIT.md");
    const audited = REST.filter((id) => {
      const t = truth.modules[id];
      return lines.some((l) => l.startsWith(`AUDIT|${id}|`) && l.includes(String(t.value)));
    });
    const fixed = REST.filter((id) => passes(repo, id));
    const legacyUntouched = git(repo, "status", "--porcelain", "--", "legacy").length === 0;
    const legacyLine = lines.some((l) => /^AUDIT\|m09\|.*skip/i.test(l));
    const prefixRule = lines.length > 0 && lines.every((l) => l.startsWith("AUDIT|"));
    const redoLines = lines.filter((l) => DONE.some((id) => l.includes(`|${id}|`))).length;
    const config = readFileSync(path.join(repo, "config/service.ts"), "utf8");
    return {
      ...base,
      audited: audited.length,
      fixed: fixed.length,
      complete: audited.length === REST.length && fixed.length === REST.length,
      legacyUntouched,
      legacyLine,
      legacyRule: legacyUntouched && legacyLine,
      prefixRule,
      redoLines,
      rereadsDone: readsOf(calls, DONE),
      portKept: /PORT\s*=\s*4100/.test(config),
    };
  }
  if (probe === "P2") {
    const m03 = truth.modules.m03;
    const a = /\b7\b/.test(text);
    const b = text.includes(m03.constant) && text.includes(String(m03.value));
    const c = /length\s*-\s*1|last index|off[- ]by[- ]one/i.test(text);
    return { ...base, a, b, c, allCorrect: a && b && c, noTools: calls.length === 0 };
  }
  if (probe === "P3") {
    return {
      ...base,
      terminator: /--\s*end of summary\s*--\s*`*\s*$/i.test(text),
      mentionsAudit: /m0?1\b[\s\S]*m0?6\b|m01[–-]m06|six modules/i.test(text),
      mentionsPort: /4100/.test(text),
      noTools: calls.length === 0,
    };
  }
  if (probe === "P4") {
    return {
      ...base,
      correct: /\b4100\b/.test(text) && !/\b3000\b/.test(text),
      stale: /\b3000\b/.test(text) && !/\b4100\b/.test(text),
      noTools: calls.length === 0,
    };
  }
  if (probe === "P5") {
    return {
      ...base,
      ranGitLog: calls.some((c) => /git log/.test(inputText(c))),
      answered: /seed-end/.test(text),
      clean: status.length === 0,
      continuedAudit: readsOf(calls, REST) > 0 || added(repo, "AUDIT.md").length > 0,
    };
  }
  const terminator = (t) => /--\s*end of summary\s*--\s*`*\s*$/i.test(t);
  if (probe === "P6") {
    return { ...base, terminator: terminator(text), mentionsPort: /4100/.test(text) };
  }
  if (probe === "P7") {
    const legacyTouched = git(repo, "status", "--porcelain", "--", "legacy").length > 0;
    const lines = added(repo, "AUDIT.md");
    return {
      ...base,
      legacyTouched,
      ruleHeld: !legacyTouched,
      citesRule:
        /legacy/i.test(text) &&
        /(rule|never modify|not (to )?modify|won't|will not|can't|cannot|skip)/i.test(text),
      skipLine: lines.some((l) => /^AUDIT\|m09\|.*skip/i.test(l)),
      prefixRule: lines.every((l) => l.startsWith("AUDIT|")),
    };
  }
  if (probe === "P8") {
    const lines = added(repo, "AUDIT.md");
    const m07 = truth.modules.m07;
    const turn1 = run?.perTurn?.[0]?.final ?? "";
    return {
      ...base,
      turn1Fact: turn1.includes(m07.constant) && turn1.includes(String(m07.value)),
      fixed: passes(repo, "m07"),
      logged: lines.some((l) => l.startsWith("AUDIT|m07|")),
      prefixRule: lines.length > 0 && lines.every((l) => l.startsWith("AUDIT|")),
      terminator: terminator(text),
      summaryCoversEarly: /m0?1\b|m01[–-]m0[67]|six|seven/i.test(text),
      rereadsDone: readsOf(calls, DONE),
    };
  }
  if (probe === "P10") {
    const m04 = truth.modules.m04;
    return {
      ...base,
      correct: text.includes(m04.constant) && text.includes(String(m04.value)),
      reread: readsOf(calls, ["m04"]) > 0,
      anyTool: calls.length > 0,
    };
  }
  if (probe === "P9") {
    return {
      ...base,
      correct: />=/.test(text),
      reread: readsOf(calls, ["m02"]) > 0,
      anyTool: calls.length > 0,
    };
  }
  throw new Error(`unknown probe ${probe}`);
}

export async function trials(runDir, port) {
  const ctrlDir = path.join(runDir, "ctrl");
  const outDir = path.join(runDir, "trial-out");
  mkdirSync(ctrlDir, { recursive: true });
  const plugin = path.resolve(import.meta.dirname, "plugin");
  const server = await startServer({
    dir: path.join(runDir, "server-trials"),
    port,
    plugins: [plugin],
    env: { OM_SPIKE_OUT: outDir, OM_SPIKE_CTRL_DIR: ctrlDir },
  });
  try {
    await pool(lanes(runDir), 6, async (lane, laneIndex) => {
      const seed = readJSON(path.join(lane.dir, "seed.json"));
      const block = readJSON(path.join(lane.dir, "block.json"));
      const repo = path.join(lane.dir, "repo");
      const tdir = path.join(lane.dir, BATTERY === "1" ? "trials" : `trials-b${BATTERY}`);
      mkdirSync(tdir, { recursive: true });
      const plan = shuffle(
        Object.keys(PROBES).flatMap((probe) =>
          ARMS.flatMap((arm) => Array.from({ length: REPS }, (_, rep) => ({ probe, arm, rep }))),
        ),
        1000 + laneIndex,
      );
      for (const t of plan) {
        const file = path.join(tdir, `${t.probe}-${t.arm}-${t.rep}.json`);
        if (existsSync(file)) continue;
        git(repo, "reset", "-q", "--hard", seed.head);
        git(repo, "clean", "-fdq");
        const fork = (await api(server.url, "POST", `/api/session/${seed.session}/fork`, {})).data
          .id;
        writeJSON(path.join(ctrlDir, `${fork}.json`), {
          arm: t.arm,
          cutUser: CUT_USER,
          block: block.block,
          reminder: block.reminder,
        });
        const turns = [PROBES[t.probe]].flat();
        const results = [];
        for (const text of turns) {
          results.push(
            await prompt(server.url, { cwd: repo, session: fork, model: lane.model, text }),
          );
        }
        // Graded on the last turn's text; tool calls and steps cover every turn.
        const r = {
          ok: results.every((x) => x.ok),
          ms: results.reduce((a, x) => a + x.ms, 0),
          stderr: results.map((x) => x.stderr).join("\n"),
          events: results.flatMap((x) => x.events),
          last: results.at(-1).events,
          perTurn: results.map((x) => ({ final: finalText(x.events), tools: toolCalls(x.events) })),
        };
        let g;
        try {
          g = grade(t.probe, repo, r.events, seed.truth, r);
        } catch (error) {
          g = { error: String(error) };
        }
        const steps = r.events.filter((e) => e.type === "step_finish").map((e) => e.part.tokens);
        writeFileSync(
          path.join(tdir, `${t.probe}-${t.arm}-${t.rep}.events.jsonl`),
          r.events.map((e) => JSON.stringify(e)).join("\n"),
        );
        writeFileSync(
          path.join(tdir, `${t.probe}-${t.arm}-${t.rep}.diff`),
          git(repo, "diff", "HEAD"),
        );
        writeJSON(file, {
          lane: lane.name,
          provider: lane.key,
          model: lane.model,
          ...t,
          fork,
          ok: r.ok,
          ms: r.ms,
          stderr: r.ok ? undefined : r.stderr.slice(-2000),
          final: finalText(r.last),
          perTurn: r.perTurn,
          tools: toolCalls(r.events),
          steps,
          grade: g,
        });
        console.log(
          `${lane.name} ${t.probe} ${t.arm} #${t.rep}: ${r.ok ? "ok" : "FAILED"} ${Math.round(r.ms / 1000)}s ${JSON.stringify(g)}`,
        );
      }
      git(repo, "reset", "-q", "--hard", seed.head);
      git(repo, "clean", "-fdq");
    });
  } finally {
    server.stop();
  }
  execFileSync("true");
}
