import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { OM_POINTER } from "../../../src/compaction.ts";

export const PHASE5 = ["L10", "L11", "L12", "L13", "L14", "L15"];
const ref = (providerID, id) => ({ providerID, id });
const wide = ref("omlive", "wide");
const tight = ref("omlive", "tight");
const narrow = ref("omlive-alt", "narrow");
const claude = ref("claude-agent", "haiku");
const summarizerPattern =
  /summarize the conversation above into a structured summary|Update the existing checkpoint in the conversation above/;
const alpha = "- Fixture marker alpha records the first session turn.";
const prompt = (marker, padding = 0) =>
  `P5_${marker}. Reply exactly OK. Do not use tools. ${" ledger".repeat(padding)}`;
const WARM = "P5_WARM. Reply with exactly OK.";

export function phase5Seed(lane) {
  return [
    { groups: [alpha] },
    ...(lane === "L14" ? [{ groups: ["- The seed records the first prompt."], buffer: true }] : []),
  ];
}

export function laneModel(lane, primary) {
  if (lane === "L11" || lane === "L14") return tight;
  if (lane === "L12") return wide;
  return primary;
}

export async function phase5Fixture(lane, dir, readTrace) {
  const file = path.join(dir, "stub.jsonl");
  let overflowed = false;
  const needsStub = ["L11", "L12", "L13", "L14"].includes(lane);
  const server = needsStub
    ? createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks));
        const lastUser = JSON.stringify(
          body.messages?.findLast(({ role }) => role === "user") ?? "",
        );
        const slow = body.model === "slow";
        const summarize = summarizerPattern.test(lastUser);
        const marker = lastUser.match(/\bP5_[A-Z_]+\b/g)?.at(-1);
        const overflow = lane === "L11" && !overflowed && marker === "P5_OVERFLOW";
        overflowed ||= overflow;
        const usage =
          lane === "L11" && marker === "P5_READY"
            ? 15_900
            : lane === "L14" && marker === "P5_GROW"
              ? 15_000
              : 500;
        appendFileSync(
          file,
          `${JSON.stringify({
            event: "stub",
            at: Date.now(),
            model: body.model,
            overflow,
            summarize,
            usage,
            checkpoint: lastUser.includes("<conversation-checkpoint>"),
            marker,
          })}\n`,
        );
        if (overflow) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "context_length_exceeded" } }));
          return;
        }
        if (slow) {
          const close = new AbortController();
          res.once("close", () => close.abort());
          try {
            await delay(20_000, undefined, { signal: close.signal });
          } catch {
            return;
          }
        }
        const content = summarize
          ? "## Objective\nUnexpected summarizer send."
          : slow
            ? "OBSERVATIONS:\nDate: November 30, 2026\n- The fixture user said to reply OK."
            : "OK";
        const id = `omp5-${randomUUID()}`;
        const tokens = { prompt_tokens: usage, completion_tokens: 7, total_tokens: usage + 7 };
        if (!body.stream) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id,
              model: body.model,
              object: "chat.completion",
              choices: [
                { index: 0, message: { role: "assistant", content }, finish_reason: "stop" },
              ],
              usage: tokens,
            }),
          );
          return;
        }
        const frame = (choices, usage) =>
          `data: ${JSON.stringify({ id, model: body.model, object: "chat.completion.chunk", choices, usage })}\n\n`;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          frame([{ index: 0, delta: { role: "assistant", content }, finish_reason: null }]) +
            frame([{ index: 0, delta: {}, finish_reason: "stop" }]) +
            frame([], tokens) +
            "data: [DONE]\n\n",
        );
      })
    : undefined;
  if (server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }
  const provider = (name, windows) => ({
    name,
    package: "@opencode/ai/providers/openai-compatible",
    settings: { baseURL: `http://127.0.0.1:${server.address().port}/${name}/v1` },
    env: ["OM_FIXTURE_KEY"],
    models: Object.fromEntries(
      Object.entries(windows).map(([id, context]) => [
        id,
        {
          name: id,
          capabilities: { input: ["text"], output: ["text"], tools: true },
          limit: { context, output: 1000 },
        },
      ]),
    ),
  });
  return {
    ...(server && {
      providers: {
        omlive: provider("omlive", { wide: 128_000, tight: 32_000, slow: 128_000 }),
        "omlive-alt": provider("omlive-alt", { narrow: 8_000 }),
      },
    }),
    ...(lane === "L13" && { options: { model: "omlive/slow" } }),
    compaction: {
      auto: ["L11", "L12", "L14"].includes(lane),
      background: lane === "L14",
      ...(lane === "L12" && { buffer: 4_000 }),
      ...(lane === "L14" && { buffer: 16_000 }),
    },
    warming:
      lane === "L15" ? { prompt: WARM, interval: "20 seconds", duration: "1 minute" } : false,
    requests: () => readTrace(file),
    async close() {
      if (!server) return;
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

export async function phase5(
  lane,
  { api, send, sessionID, traces, until, fixture, dir, save, archive },
) {
  const route = `/api/session/${sessionID}`;
  const entries = (event) =>
    traces().filter((item) => item.event === event && item.sessionID === sessionID);
  const primary = () => entries("hook").at(-1);
  const publishing = () =>
    entries("record").filter(({ record }) => record.kind === "activation" && record.preparation);
  const wait = () => api("POST", `/api/experimental/session/${sessionID}/wait`);
  const context = () => api("GET", `${route}/context`);
  const messages = () => api("GET", `${route}/message?limit=50&order=asc`);
  const switchTo = (model) => api("POST", `${route}/model`, { model });
  const sendMarker = (name, padding, model) => send(sessionID, prompt(name, padding), model);
  const witness = [];
  const compact = async () => {
    await api("POST", `${route}/compact`, {});
    await wait();
  };
  async function checkpoint(name) {
    const rows = await context();
    save(`${name}-context`, rows);
    const row = rows[0];
    assert.equal(row?.type, "compaction");
    assert.equal(row.status, "completed");
    assert.equal(row.summary, OM_POINTER);
    assert.equal(row.native, undefined);
    const id = row.metadata?.omPreparation;
    const prepared = entries("prepared").find((candidate) => candidate.id === id);
    assert.ok(id && prepared, "Checkpoint does not match a preparation trace");
    const firstUncovered = prepared.units.find((unit) => !unit.covered)?.visibleId;
    assert.ok(firstUncovered, "Fixture has no uncovered unit to keep");
    assert.equal(row.metadata.keepID, prepared.keepID);
    assert.equal(prepared.keepID, firstUncovered);
    const record = entries("record").find(
      ({ record }) => record.kind === "preparation" && record.id === id,
    )?.record;
    assert.equal(record?.keepID, firstUncovered);
    assert.equal(record.mode, "text");
    const kept = (await messages()).find(({ id }) => id === firstUncovered);
    const keptStart =
      kept?.type === "user"
        ? `[User]: ${kept.text}`
        : `[Assistant]: ${kept?.content.find(({ type }) => type === "text")?.text}`;
    assert.equal(typeof row.metadata.recent, "string");
    assert.ok(
      row.metadata.recent.startsWith(keptStart),
      "Checkpoint recent text starts at the wrong row",
    );
    witness.push({
      name,
      id,
      checkpoint: row.id,
      keepID: prepared.keepID,
      firstUncovered,
      recentStartsAtKeep: true,
    });
    return row;
  }
  function zeroSummarizer() {
    assert.ok(!traces().some(({ event }) => event === "compaction-feed-error"));
    assert.ok(
      entries("compaction-event").some(({ type }) => type === "session.compaction.started"),
      "No live compaction event capture",
    );
    const delta = entries("compaction-event").filter(
      ({ type }) => type === "session.compaction.delta",
    );
    const transport = entries("wire");
    assert.ok(
      transport.some(({ kind }) => kind === "primary"),
      "No live primary transport capture",
    );
    const wire = transport.filter(({ summarize, kind }) => summarize || kind === "compaction");
    const stub = fixture.requests().filter(({ summarize }) => summarize);
    assert.deepEqual([delta.length, wire.length, stub.length], [0, 0, 0]);
    return { total: 0, delta: delta.length, wire: wire.length, stub: stub.length };
  }

  const oldPad = lane === "L12" ? 3_000 : 2_700;
  await sendMarker("OLD", oldPad);
  await sendMarker(lane === "L11" ? "READY" : "KEEP", 2_200);
  const prefixBefore = primary()?.prefix;
  assert.match(prefixBefore ?? "", /^[a-f0-9]{64}$/);

  let generate;
  let cancelled;
  let claudeSync;
  if (lane === "L10") {
    await compact();
    await checkpoint("manual");
    await sendMarker("FOLLOW");
  } else if (lane === "L11") {
    await sendMarker("AUTO", 200);
    await checkpoint("automatic");
    await sendMarker("OVERFLOW", 2_200);
    await checkpoint("overflow");
    assert.equal(fixture.requests().filter(({ overflow }) => overflow).length, 1);
    assert.ok(
      fixture.requests().some(({ marker, checkpoint }) => marker === "P5_OVERFLOW" && checkpoint),
    );
  } else if (lane === "L12") {
    await switchTo(narrow);
    await sendMarker("SWITCH", 0, narrow);
    const row = await checkpoint("provider-switch");
    assert.equal(row.model.providerID, narrow.providerID);
    await switchTo(claude);
    await sendMarker("CLAUDE", 0, claude);
    const history = await context();
    save("claude-context", history);
    assert.equal(history[0]?.id, row.id, "Claude switch must not expand raw history");
    assert.equal(primary()?.checkpoint, true, "OpenCode must give Claude the text checkpoint");
    const sdkDirectory = path.join(
      homedir(),
      ".claude",
      "projects",
      path.join(dir, "project").replace(/[^a-zA-Z0-9-]/g, "-"),
    );
    const sdkTurns = readdirSync(sdkDirectory)
      .filter((name) => name.endsWith(".jsonl"))
      .flatMap((name) =>
        readFileSync(path.join(sdkDirectory, name), "utf8")
          .trim()
          .split("\n")
          .map(JSON.parse)
          .filter(({ type }) => type === "user"),
      );
    const catchUp = sdkTurns.find(({ message }) => {
      const body = JSON.stringify(message);
      return (
        body.includes("P5_CLAUDE") &&
        body.includes("<conversation-checkpoint>") &&
        body.includes("P5_SWITCH")
      );
    });
    assert.ok(catchUp, "No Claude SDK catch-up turns carry the checkpoint and the user request");
    claudeSync = { decision: "fresh", inferred: true, catchesUpFromCheckpoint: true };
    save("claude-sync", claudeSync);
  } else if (lane === "L13") {
    await api("POST", `${route}/compact`, {});
    const start = await until(
      ({ sessionID: id, event }) => id === sessionID && event === "prepare-start",
      "commit-time prepare",
      15_000,
    );
    const deadline = Date.now() + 10_000;
    while (!fixture.requests().some(({ model }) => model === "slow")) {
      assert.ok(Date.now() < deadline, "Slow observer did not receive a request");
      await delay(50);
    }
    await api("POST", `${route}/interrupt`, { resume: false });
    await wait();
    const failed = await messages();
    save("cancelled-rows", failed);
    const row = failed.find(({ id }) => id === start.checkpoint);
    assert.equal(row?.status, "failed");
    assert.equal(row.error?.type, "aborted");
    assert.ok(!failed.some(({ type, status }) => type === "compaction" && status === "completed"));
    await sendMarker("AFTER_CANCEL");
    assert.equal(primary()?.prefix, prefixBefore);
    assert.equal(entries("prepared").length, 0);
    cancelled = {
      checkpoint: row.id,
      error: row.error.type,
      prefixBefore,
      prefixAfter: primary().prefix,
    };
  } else if (lane === "L14") {
    await sendMarker("GROW");
    const prep = await until(
      ({ sessionID: id, event, checkpoint }) =>
        id === sessionID && event === "prepared" && checkpoint === undefined,
      "background preparation",
      8_000,
    );
    await sendMarker("REUSE", 900);
    const row = await checkpoint("background-reuse");
    assert.equal(row.metadata.omPreparation, prep.id);
    assert.equal(entries("prepare-start").length, 1);
  } else {
    assert.equal(lane, "L15");
    await compact();
    const row = await checkpoint("generate-checkpoint");
    const observationCount = traces().filter(
      ({ event, kind }) => event === "generate" && kind === "observe",
    ).length;
    await api("POST", `${route}/generate`, { prompt: "P5_DIRECT. Reply with exactly OK." });
    const direct = entries("generate-hook").find(({ purpose }) => purpose === "direct");
    assert.ok(direct, "Direct request did not call the generate hook");
    assert.equal(direct.keysBefore, direct.keysAfter);
    assert.equal(publishing().length, 0, "Generate must not publish a checkpoint");
    await sendMarker("AFTER_GENERATE");
    assert.equal(direct.prefix, primary()?.prefix);
    assert.equal(direct.historyPrefix, primary()?.historyPrefix);
    await api("POST", `${route}/command`, {
      name: "goal",
      text: "P5_GOAL. Output exactly OK to complete this objective. Do not use tools.",
    });
    await archive(sessionID);
    await wait();
    const goal = await until(
      ({ sessionID: id, event, purpose }) =>
        id === sessionID && event === "generate-hook" && purpose === "goal",
      "goal judge generate",
      30_000,
    );
    const warm = await until(
      ({ sessionID: id, event, purpose }) =>
        id === sessionID && event === "generate-hook" && purpose === "warm",
      "warming generate",
      70_000,
    );
    await until(
      ({ sessionID: id, event, kind, status, purpose }) =>
        id === sessionID &&
        event === "wire-response" &&
        kind === "generate" &&
        status === 200 &&
        purpose === "warm",
      "warming provider response",
      30_000,
    );
    for (const entry of [goal, warm]) {
      assert.equal(entry.prefix, direct.prefix);
      assert.equal(entry.keysBefore, entry.keysAfter);
    }
    assert.equal(
      traces().filter(({ event, kind }) => event === "generate" && kind === "observe").length,
      observationCount,
    );
    const log = readFileSync(path.join(dir, "server.log"), "utf8");
    assert.match(log, /warming session/);
    assert.doesNotMatch(log, /stopped warming session after a cache miss/);
    generate = {
      checkpoint: row.id,
      primaryPrefix: direct.prefix,
      historyPrefix: direct.historyPrefix,
      requests: [direct, goal, warm].map(({ purpose, prefix, keysBefore, keysAfter }) => ({
        purpose,
        prefix,
        keysBefore,
        keysAfter,
      })),
    };
  }
  if (lane === "L13") assert.equal(publishing().length, 0);
  for (const item of witness) {
    const count = publishing().filter(({ record }) => record.preparation === item.id).length;
    assert.equal(count, 1, `${item.name} publishes exactly once`);
    item.publications = count;
  }
  assert.equal(publishing().length, witness.length);
  return {
    sessionID,
    summarizerSends: zeroSummarizer(),
    checkpoints: witness,
    cancelled,
    generate,
    claudeSync,
  };
}
