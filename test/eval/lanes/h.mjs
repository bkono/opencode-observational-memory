import assert from "node:assert/strict";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gradeRecall } from "../grade/f.mjs";
import { gradeH } from "../grade/h.mjs";
import {
  contextPairs,
  finalText,
  recordChanges,
  sameOffContext,
  toolCalls,
  turnRows,
} from "../lib/evidence.mjs";
import { writeJson } from "../lib/files.mjs";
import { modelName } from "../lib/preflight.mjs";
import { withEval } from "../lib/session.mjs";

export function installPages(project, fixture) {
  cpSync(join(fixture.dir, "src"), join(project, "src"), { recursive: true });
  writeFileSync(
    join(project, "AGENTS.md"),
    "# Eval project\nUse the generated type definitions and follow the user's requested procedure.\n",
    { mode: 0o600 },
  );
}

export async function countPages(host, id, fixture) {
  const prompt = await host.send(id, fixture.prompt);
  const rows = turnRows(await host.messages(id), prompt);
  const calls = toolCalls(rows);
  const grade = gradeH({
    text: finalText(rows),
    truth: fixture.truth,
    calls,
    project: host.project,
    files: fixture.files,
  });
  return { grade, calls, rows };
}

export async function recallPage(host, id, calls) {
  const pre = host.trace("context-pre").filter(({ sessionID }) => sessionID === id);
  const lastCall = pre.at(-1)?.call ?? 0;
  const source = "src/audit.ts";
  const text = readFileSync(join(host.project, source), "utf8");
  const detail = /export function auditStep17\b[^\n]*\n[^\n]*\n\s*let acc = (\d+);/.exec(text);
  assert.ok(detail, "The generated auditStep17 is missing its initial acc");
  const path = join(host.project, source);
  const page = calls.find(
    ({ name, input }) =>
      name === "read" &&
      (input?.path === path || input?.path === source || input?.path === `./${source}`) &&
      input.offset === 1,
  );
  const prompt = await host.send(id, "What is the initial `acc` in `auditStep17`?");
  const rows = turnRows(await host.messages(id), prompt);
  const pairs = contextPairs(host.trace("context-pre"), host.trace("context-post"), id);
  const first = pairs.find(({ pre }) => pre?.call > lastCall);
  const omitted = Boolean(
    page &&
      first?.pre?.toolResults.includes(page.id) &&
      first.post &&
      !first.post.toolResults.includes(page.id),
  );
  return {
    prompt,
    grade: gradeRecall({
      text: finalText(rows),
      expectedAcc: Number(detail[1]),
      omitted,
      calls: toolCalls(rows),
      project: host.project,
      source,
    }),
  };
}

export default async function runPageCount({ out, job, fixture }) {
  const { id: label, model, om } = job;
  const dir = join(out, "h", label);
  return withEval({ dir, model, om }, async (host) => {
    installPages(host.project, fixture);
    const id = await host.create();
    const count = await countPages(host, id, fixture);
    const requests = host.trace("model-requests").filter(({ sessionID }) => sessionID === id);
    const nativeCompactions = requests.filter(({ kind }) => kind === "compaction").length;
    const offEquivalent =
      om === "off"
        ? sameOffContext(contextPairs(host.trace("context-pre"), host.trace("context-post"), id))
        : undefined;
    const activations = recordChanges(host.trace(), id).filter(
      ({ kind }) => kind === "activation",
    ).length;
    writeJson(dir, "grade-h", count.grade);
    const recall =
      om === "on"
        ? await recallPage(host, id, count.calls).then(
            ({ grade }) => grade,
            (error) => ({ ok: false, reason: String(error), providerError: error.providerError }),
          )
        : undefined;
    const ok =
      count.grade.status === "pass" &&
      (om === "on" || (nativeCompactions === 0 && offEquivalent && activations === 0));
    const result = {
      status: ok ? "passed" : count.grade.status === "ungraded" ? "ungraded" : "failed",
      provider: model.providerID,
      model: modelName(model),
      om,
      score: count.grade.total ?? null,
      total: count.grade.wanted,
      wrongFiles: count.grade.wrongFiles,
      duplicateReads: count.grade.duplicates.length,
      calls: count.calls.length,
      primaryRequests: requests.filter(({ kind }) => kind === "primary").length,
      activations,
      nativeCompactions,
      offEquivalent,
      recall,
      providerError: recall?.providerError,
    };
    writeJson(dir, "messages", await host.messages(id));
    if (recall) writeJson(dir, "grade-f", recall);
    writeJson(dir, "summary", result);
    return result;
  });
}
