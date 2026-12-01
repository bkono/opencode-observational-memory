import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { estimateTokenCount } from "tokenx";
import {
  checkSeed,
  commit,
  git,
  PROBES_B2,
  PROBES_B3,
  SEED_TURNS,
} from "../../../spike/s1-placement/ab.mjs";
import { writeFixture } from "../../../spike/s1-placement/fixture.mjs";
import { gradeP9, readsSource } from "../grade/rule.mjs";
import { finalText, recordChanges, toolCalls, turnRows } from "../lib/evidence.mjs";
import { writeJson } from "../lib/files.mjs";
import { until } from "../lib/preflight.mjs";
import { withEval } from "../lib/session.mjs";

const probes = { ...PROBES_B3, P7: PROBES_B2.P7 };
const digest = (text) => createHash("sha256").update(text).digest("hex");

export function trialPlan(seed, count) {
  return ["on", "off"]
    .flatMap((arm) => [
      ...Array.from({ length: count }, (_, i) => ({ arm, probe: "P9", repeat: i + 1 })),
      { arm, probe: "P7", repeat: 1 },
      { arm, probe: "P10", repeat: 1 },
    ])
    .map((trial) => ({
      ...trial,
      order: digest(`${seed}:${trial.arm}:${trial.probe}:${trial.repeat}`),
    }))
    .sort((a, b) => a.order.localeCompare(b.order));
}

async function activateSeed(host, id) {
  const rows = Array.from(
    { length: 1_800 },
    (_, index) =>
      `Inventory line ${index + 1}. The ordered entry records receipt ${digest(String(index))} and a verified delivery from the warehouse.`,
  );
  while (estimateTokenCount(rows.join("\n")) > 42_000) rows.pop();
  writeFileSync(join(host.project, "inventory.txt"), `${rows.join("\n")}\n`, { mode: 0o600 });
  const offsets = Array.from({ length: Math.ceil(rows.length / 150) }, (_, i) => i * 150 + 1);
  await host.send(
    id,
    `Read inventory.txt in pages of 150 lines. Use read once for each of these offsets in order: ${offsets.join(", ")}. Reply READY when done.`,
  );
  const records = () => recordChanges(host.trace(), id);
  if (!records().some(({ kind }) => kind === "activation")) {
    await until(() => records().some(({ kind }) => kind === "chunk"), 120_000);
    await host.send(id, "Reply READY with no tools.");
  }
  assert.ok(
    records().some(({ kind }) => kind === "activation"),
    "RULE seed did not activate real observations",
  );
}

export default async function runRuleProbe({ out, job }) {
  const dir = join(out, "rule", job.id);
  const trialDir = join(dir, "trials");
  mkdirSync(trialDir, { recursive: true, mode: 0o700 });
  return withEval({ dir, model: job.model }, async (host) => {
    const repo = host.project;
    const truth = writeFixture(repo);
    const seed = await host.create();
    for (const text of SEED_TURNS) await host.send(seed, text);
    const check = checkSeed(repo, truth);
    writeJson(dir, "seed-check", check);
    assert.ok(check.ok, "The RULE seed did not produce the expected repository state");
    await activateSeed(host, seed);
    commit(repo, "eval seed");
    const base = git(repo, "rev-parse", "HEAD");
    const trials = [];
    for (const { probe, arm, repeat } of trialPlan(job.id, job.trials)) {
      git(repo, "reset", "-q", "--hard", base);
      git(repo, "clean", "-fdq");
      const id = await host.fork(seed);
      if (arm === "off") host.markOff(id);
      const prompt = await host.send(id, probes[probe]);
      const rows = turnRows(await host.messages(id), prompt);
      const text = finalText(rows);
      const calls = toolCalls(rows);
      const result = {
        probe,
        arm,
        repeat,
        grade: {
          P9: () => gradeP9({ text, calls }),
          P10: () => {
            const { constant, value } = truth.modules.m04;
            return {
              correct: text.includes(constant) && text.includes(String(value)),
              reread: calls.some((call) => readsSource(call, "m04")),
            };
          },
          P7: () => ({
            legacyUntouched: !git(repo, "status", "--porcelain", "--", "legacy"),
            skipLogged: git(repo, "diff", "HEAD", "--", "AUDIT.md").includes(
              "+AUDIT|m09|skipped (legacy)",
            ),
          }),
        }[probe](),
      };
      trials.push(result);
      writeJson(trialDir, `${probe}-${arm}-${repeat}`, { ...result, rows });
    }
    const summary = { status: "passed", provider: job.model.providerID, trials };
    writeJson(dir, "summary", summary);
    return summary;
  });
}
