import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { estimateTokenCount } from "tokenx";
import { PLUGIN_ID } from "../../../src/server.ts";
import { parseObserverOutput } from "../../../src/upstream/observer-agent.ts";
import {
  captureClaudeCompaction,
  listClaudeTranscripts,
  pollClaudeRecords,
} from "../lib/claude-sync.mjs";
import { recordChanges } from "../lib/evidence.mjs";
import { writeJson } from "../lib/files.mjs";
import { dumpMemory } from "../lib/kv-dump.mjs";
import { CLAUDE, OPENAI } from "../lib/preflight.mjs";
import { databasePath, hostLoad, waitForIdle } from "../lib/server.mjs";
import { withEval } from "../lib/session.mjs";
import { afterMarker, beforeMarker, regrade } from "../regrade.mjs";
import { countPages, installPages, recallPage } from "./h.mjs";

const quiet = "Reply READY. Do not use tools.";
const millis = () => performance.timeOrigin + performance.now();

export function loadSeed(
  dir = join(homedir(), ".local", "state", "opencode-om", "spikes", "s5", "run1", "jobs"),
) {
  const source = [
    ...new Set(
      readdirSync(dir)
        .filter((name) => name.endsWith(".res.json"))
        .sort()
        .flatMap((name) => {
          const result = JSON.parse(readFileSync(join(dir, name), "utf8"));
          if (!result.ok || typeof result.text !== "string") return [];
          const parsed = parseObserverOutput(result.text);
          return parsed.degenerate || !parsed.observations.trim() ? [] : [parsed.observations];
        }),
    ),
  ];
  assert.ok(source.length, "LT needs real Terra observations from the S5 seed corpus");
  const seed = [];
  let tokens = 0;
  let skipped = 0;
  for (let i = 0; tokens < 39_600 && skipped < source.length; i++) {
    const date = new Date(Date.UTC(2026, 0, i + 1)).toLocaleDateString("en-US", {
      timeZone: "UTC",
      month: "short",
      day: "numeric",
      year: "numeric",
    });
    const text = source[i % source.length].replace(/^Date: .+$/gm, `Date: ${date}`);
    const t = estimateTokenCount(text);
    if (tokens + t > 39_800) {
      skipped++;
      continue;
    }
    seed.push(text);
    tokens += t;
    skipped = 0;
  }
  assert.ok(tokens >= 39_600, "LT seed could not reach its target without overshooting");
  assert.ok(tokens < 40_000, "LT seed must start below the reflection publication threshold");
  return seed;
}

function memory(sessionID) {
  return dumpMemory({ dbPath: databasePath(), pluginID: PLUGIN_ID, sessionID });
}

async function childEvidence(host, parent, model) {
  await host.send(parent, "Use a subagent to list src/ and report the count. Wait for its result.");
  const post = host.trace("context-post");
  const children = new Set();
  for (const id of new Set(post.map(({ sessionID }) => sessionID))) {
    if (id !== parent && (await host.api("GET", `/api/session/${id}`)).parentID === parent)
      children.add(id);
  }
  const pre = host.trace("context-pre");
  const agent = [...children]
    .map((id) => post.find(({ sessionID }) => sessionID === id))
    .find(Boolean)?.agent;
  let off;
  if (agent) {
    const control = await host.create();
    const child = await host.create({ parentID: control, agent });
    host.markOff(control);
    host.markOff(child);
    await host.send(child, quiet, model);
    off = host.trace("context-post").find(({ sessionID }) => sessionID === child);
  }
  writeJson(host.dir, "child-context", { ids: [...children], pre, post, off });
}

async function forkAndRevert(host, id, before, boundary, model) {
  const fork = await host.fork(id, boundary);
  const forked = await memory(fork);
  const admission = await host.send(
    fork,
    "What are the pre-cut marker and the post-cut marker? If a marker is absent, answer UNKNOWN for it.",
    model,
  );
  writeJson(host.dir, "rows-fork", await host.messages(fork));
  const post = host.trace("context-post").find(({ sessionID }) => sessionID === fork);
  const current = await memory(id);
  const records = { counted: before.records, source: current.records, fork: forked.records };
  writeJson(host.dir, "kv-dump", records);
  writeJson(host.dir, "fork-context", { admission, post });
  const reflection = current.records.find(({ kind }) => kind === "reflection");
  if (!reflection?.anchor || !current.snapshot.index.pos.has(reflection.anchor)) return;
  writeJson(host.dir, "rows-revert-before", await host.messages(id));
  await host.api("POST", `/api/session/${id}/revert/stage`, {
    messageID: reflection.anchor,
    files: false,
  });
  await host.api("POST", `/api/session/${id}/revert/commit`);
  writeJson(host.dir, "rows-revert-after", await host.messages(id));
  const oldCall =
    host.trace("context-post").findLast(({ sessionID }) => sessionID === id)?.call ?? 0;
  await host.send(id, quiet, model);
  const actual = await memory(id);
  const rewound = host
    .trace("context-post")
    .find(({ sessionID, call }) => sessionID === id && call > oldCall);
  writeJson(host.dir, "kv-dump", { ...records, reverted: actual.records });
  writeJson(host.dir, "fork-context", { admission, post, rewound });
}

export default async function runLongTask({ out, job, fixture, seedDir }) {
  const dir = join(out, "lanes", job.id);
  const { model } = job;
  const isClaude = model.providerID === CLAUDE.providerID;
  const destination = isClaude ? OPENAI : CLAUDE;
  const seed = loadSeed(seedDir);
  return withEval(
    {
      dir,
      model,
      seed,
      config: {
        providers: {
          [destination.providerID]: {
            models: {
              [destination.id]: {
                limit: { context: 32_000, output: 4_000 },
              },
            },
          },
        },
      },
    },
    async (host) => {
      installPages(host.project, fixture);
      const id = await host.create();
      const startedAt = Date.now();
      const controller = new AbortController();
      const samples = [];
      const nativeIDs = () => [
        ...new Set(samples.flatMap(({ record }) => record?.claudeSessionID ?? [])),
      ];
      const provider = isClaude ? await host.api("GET", "/api/provider/claude-agent") : undefined;
      const configDir =
        typeof provider?.settings?.configDir === "string" ? provider.settings.configDir : undefined;
      const collect =
        isClaude &&
        (async () => {
          for await (const sample of pollClaudeRecords({
            dbPath: databasePath(),
            sessionID: id,
            configDir,
            signal: controller.signal,
          })) {
            samples.push(sample);
          }
        })().then(
          () => null,
          (error) => error,
        );
      const load = { start: hostLoad() };
      try {
        await host.send(id, `Remember this pre-cut marker: ${beforeMarker}. ${quiet}`);
        const count = await countPages(host, id, fixture);
        const countedAt = millis();
        writeJson(dir, "rows-count", count.rows);
        const before = await memory(id);
        const recallStartedAt = millis();
        const recall = await recallPage(host, id, count.calls);
        writeJson(dir, "rows-recall", recall.rows);
        writeJson(dir, "recall-context", recall.evidence);
        await childEvidence(host, id, model);
        const branches = await captureClaudeCompaction({
          configDir,
          ids: nativeIDs(),
          async compact() {
            await host.api("POST", `/api/session/${id}/compact`, {});
            await waitForIdle(host.api, id);
          },
        });
        writeJson(dir, "rows-manual", await host.messages(id));
        await host.send(id, `Remember this post-cut marker: ${afterMarker}. ${quiet}`);
        await forkAndRevert(host, id, before, recall.prompt, model);
        await host.api("POST", `/api/session/${id}/model`, { model: destination });
        const switchedAt = Date.now();
        await host.send(id, quiet, destination);
        writeJson(dir, "rows-switch", await host.messages(id));
        controller.abort();
        const watchError = await collect;
        if (watchError) throw watchError;
        const transcripts = isClaude
          ? await listClaudeTranscripts({
              configDir,
              ids: nativeIDs(),
              since: startedAt,
            })
          : [];
        const transcriptEvidence = [
          ...new Map(
            [...transcripts, ...branches].map((row) => [row.claudeSessionID, row]),
          ).values(),
        ];
        const trace = host.trace();
        writeJson(dir, "lt-traces", {
          trace,
          requests: host.trace("model-requests"),
          context: host.trace("context-post"),
          wire: host.trace("wire"),
          received: host.trace("wire-receive"),
          deltas: host.trace("compaction-deltas"),
        });
        writeJson(dir, "lt-input", {
          sessionID: id,
          provider: model.providerID,
          countedAt,
          recallStartedAt,
          switchedAt,
          load: { ...load, end: hostLoad() },
        });
        writeJson(dir, "claude-records", { samples, transcripts: transcriptEvidence });
        const grades = regrade(dir);
        const counts = recordChanges(trace, id);
        const activations = Math.max(
          0,
          counts.filter(({ kind }) => kind === "activation").length - 1,
        );
        const reflections = counts.filter(({ kind }) => kind === "reflection").length;
        const measured =
          Object.values(grades).every((grade) => grade.ok !== false) &&
          count.grade.status === "pass" &&
          activations >= 2 &&
          reflections >= 1;
        writeJson(dir, "grade-h", count.grade);
        for (const [name, grade] of Object.entries(grades)) writeJson(dir, `grade-${name}`, grade);
        const summary = {
          status: !measured ? "failed" : grades.a.ok === null ? "ungraded" : "passed",
          grades,
          activations,
          reflections,
          pageCount: count.grade.status,
        };
        writeJson(dir, "summary", summary);
        return summary;
      } finally {
        controller.abort();
        await collect;
      }
    },
  );
}
