import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { estimateTokenCount } from "tokenx";
import { createProjection, timeFormats } from "../../../src/projection.ts";
import { PLUGIN_ID } from "../../../src/server.ts";
import { replay } from "../../../src/store.ts";
import { parseObserverOutput } from "../../../src/upstream/observer-agent.ts";
import { gradeClaude, gradeOpenAI } from "../grade/a.mjs";
import { gradeHooks } from "../grade/b.mjs";
import { gradeCompaction } from "../grade/c.mjs";
import { gradeChildren } from "../grade/d.mjs";
import { gradeForkRevert } from "../grade/e.mjs";
import { gradeProviders } from "../grade/g.mjs";
import { listClaudeTranscripts, pollClaudeRecords } from "../lib/claude-sync.mjs";
import {
  contextPairs,
  finalText,
  gradeCheckpointRows,
  joinClaude,
  joinOpenAI,
  recordChanges,
  turnRows,
} from "../lib/evidence.mjs";
import { writeJson } from "../lib/files.mjs";
import { dumpMemory } from "../lib/kv-dump.mjs";
import { CLAUDE, OPENAI } from "../lib/preflight.mjs";
import { databasePath, hostLoad, waitForIdle } from "../lib/server.mjs";
import { withEval } from "../lib/session.mjs";
import { countPages, installPages, recallPage } from "./h.mjs";

const beforeMarker = "CEDAR-LANTERN-8421";
const afterMarker = "MARBLE-KITE-3956";
const quiet = "Reply READY. Do not use tools.";
const millis = () => performance.timeOrigin + performance.now();

function loadSeed(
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
  for (let i = 0; tokens < 36_000; i++) {
    const date = new Date(Date.UTC(2026, 0, i + 1)).toLocaleDateString("en-US", {
      timeZone: "UTC",
      month: "short",
      day: "numeric",
      year: "numeric",
    });
    const text = source[i % source.length].replace(/^Date: .+$/gm, `Date: ${date}`);
    seed.push(text);
    tokens += estimateTokenCount(text);
  }
  assert.ok(tokens < 40_000, "LT seed must start below the reflection publication threshold");
  return seed;
}

function blockSha(snapshot, at) {
  const project = createProjection(timeFormats("UTC").day);
  const result = project({ entries: [], unitsById: new Map() }, snapshot, at);
  const part = result.messages[0]?.content[0];
  if (part?.type === "text")
    return createHash("sha256").update(JSON.stringify(part.text)).digest("hex");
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
  const requests = [...children].flatMap((id) => contextPairs(host.trace("context-pre"), post, id));
  const agent = requests.find(({ post }) => post)?.post.agent;
  let offToolNames;
  if (agent) {
    const control = await host.create();
    const child = await host.create({ parentID: control, agent });
    host.markOff(control);
    host.markOff(child);
    await host.send(child, quiet, model);
    offToolNames = host
      .trace("context-post")
      .find(({ sessionID }) => sessionID === child)?.toolNames;
  }
  return gradeChildren({ requests, offToolNames });
}

async function forkAndRevert(host, id, before, boundary, model) {
  const fork = await host.fork(id, boundary);
  const forked = await memory(fork);
  const admission = await host.send(
    fork,
    "What are the pre-cut marker and the post-cut marker? If a marker is absent, answer UNKNOWN for it.",
    model,
  );
  const answer = finalText(turnRows(await host.messages(fork), admission));
  const forkPost = host.trace("context-post").find(({ sessionID }) => sessionID === fork);
  const recall = {
    beforeAnswered: answer.includes(beforeMarker),
    afterAnswered: answer.includes(afterMarker),
  };
  const forkEvidence = {
    expectedSha: blockSha(before.snapshot, forkPost?.at ?? Date.now()),
    blockSha: forkPost?.memorySha,
    expectedRecords: before.snapshot.live,
    replayedRecords: forked.snapshot.live,
  };
  const current = await memory(id);
  const reflection = current.records.find(({ kind }) => kind === "reflection");
  if (!reflection?.anchor) return gradeForkRevert({ fork: forkEvidence, recall });
  const cut = current.snapshot.index.pos.get(reflection.anchor);
  if (cut === undefined) return gradeForkRevert({ fork: forkEvidence, recall });
  const expectedRecords = current.snapshot.live.filter(
    ({ anchor }) =>
      anchor === undefined || (current.snapshot.index.pos.get(anchor) ?? Infinity) < cut,
  );
  const expected = replay(expectedRecords);
  await host.api("POST", `/api/session/${id}/revert/stage`, {
    messageID: reflection.anchor,
    files: false,
  });
  await host.api("POST", `/api/session/${id}/revert/commit`);
  const oldCall =
    host.trace("context-post").findLast(({ sessionID }) => sessionID === id)?.call ?? 0;
  await host.send(id, quiet, model);
  const actual = await memory(id);
  const rewound = host
    .trace("context-post")
    .find(({ sessionID, call }) => sessionID === id && call > oldCall);
  writeJson(host.dir, "kv-dump", {
    source: current.records,
    fork: forked.records,
    reverted: actual.records,
  });
  return gradeForkRevert({
    fork: forkEvidence,
    revert: {
      expectedSha: blockSha(expected, rewound?.at ?? Date.now()),
      blockSha: rewound?.memorySha,
      expectedRecords,
      replayedRecords: actual.snapshot.live,
    },
    recall,
  });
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
      const controller = new AbortController();
      const samples = [];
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
        const changes = () => recordChanges(host.trace(), id);
        const trace = () => host.trace().filter(({ sessionID }) => sessionID === id);
        const requests = () =>
          host.trace("model-requests").filter(({ sessionID }) => sessionID === id);
        const countedAt = millis();
        const before = await memory(id);
        const recall = await recallPage(host, id, count.calls);
        const d = await childEvidence(host, id, model);
        await host.api("POST", `/api/session/${id}/compact`, {});
        await waitForIdle(host.api, id);
        const manual = await host.messages(id);
        await host.send(id, `Remember this post-cut marker: ${afterMarker}. ${quiet}`);
        const e = await forkAndRevert(host, id, before, recall.prompt, model);
        await host.api("POST", `/api/session/${id}/model`, { model: destination });
        const switchedAt = Date.now();
        await host.send(id, quiet, destination);
        const rows = await host.messages(id);
        const checkpoints = new Map(
          [...gradeCheckpointRows(manual, id), ...gradeCheckpointRows(rows, id, switchedAt)].map(
            (row) => [row.id, row],
          ),
        );
        const c = gradeCompaction({
          modelRequests: requests(),
          checkpoints: [...checkpoints.values()],
          trace: trace(),
        });
        controller.abort();
        const watchError = await collect;
        if (watchError) throw watchError;
        const post = host
          .trace("context-post")
          .filter(({ sessionID, at }) => sessionID === id && at <= countedAt);
        const a = isClaude
          ? gradeClaude(
              joinClaude({
                samples: samples.filter(({ at }) => at <= countedAt + 100),
                changes: changes(),
                rows: manual,
              }),
            )
          : gradeOpenAI(
              joinOpenAI({
                sessionID: id,
                post,
                requests: requests().filter(({ at }) => at <= countedAt),
                wire: host.trace("wire"),
                received: host.trace("wire-receive"),
                rows: manual.filter(({ time }) => time.created <= countedAt),
                changes: changes(),
              }),
            );
        if (isClaude) {
          const ids = [...new Set(samples.flatMap(({ record }) => record?.claudeSessionID ?? []))];
          writeJson(dir, "claude-records", {
            samples,
            transcripts: await listClaudeTranscripts({ configDir, ids }),
          });
        }
        const hooks = trace().filter(({ event }) => event === "hook");
        const b = gradeHooks(hooks, { ...load, end: hostLoad() });
        const g = gradeProviders(trace());
        const grades = { a, b, c, d, e, f: recall.grade, g };
        const counts = changes();
        const activations = Math.max(
          0,
          counts.filter(({ kind }) => kind === "activation").length - 1,
        );
        const reflections = counts.filter(({ kind }) => kind === "reflection").length;
        const ok =
          Object.values(grades).every((grade) => grade.ok) &&
          count.grade.status === "pass" &&
          activations >= 2 &&
          reflections >= 1;
        writeJson(dir, "messages", rows);
        writeJson(dir, "grade-h", count.grade);
        for (const [name, grade] of Object.entries(grades)) writeJson(dir, `grade-${name}`, grade);
        const summary = {
          status: ok ? "passed" : "failed",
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
