import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { estimateTokenCount } from "tokenx";
import { THRESHOLDS } from "../../../src/engine/config.ts";
import { activeObservations } from "../../../src/projection.ts";
import { OM_RPC } from "../../../src/rpc.ts";
import {
  composeReflectionExtractors,
  filterObserverExtractors,
} from "../../../src/upstream/built-in-extractors.ts";
import { buildReflectorPrompt } from "../../../src/upstream/reflector-agent.ts";

export const REFLECTION_LANES = ["L18", "L18b"];
const SEED = "L18_SEED";
const GROW = "L18_GROW";

export function reflectionSeed(lane, groups) {
  let tokens = 0;
  const cut = groups.findIndex((group) => {
    tokens += estimateTokenCount(group);
    return tokens > 39_500;
  });
  assert.ok(cut > 0, "Expected the real observer corpus to fill the reflection band");
  const active = groups.slice(0, cut);
  const seededTokens = active.reduce((sum, group) => sum + estimateTokenCount(group), 0);
  const crossing = groups.slice(cut).join("\n\n");
  assert.ok(seededTokens >= 39_000, `Seed below 39k: ${seededTokens}`);
  assert.ok(seededTokens + estimateTokenCount(crossing) >= THRESHOLDS.reflectionTokens);
  return [
    { user: SEED, groups: active, synthetic: true },
    {
      user: GROW,
      groups: [crossing],
      ...(lane === "L18" ? { buffer: true } : { synthetic: true }),
    },
  ];
}

export async function reflectionLane(
  lane,
  { api, project, sessionID, prompt, traces, until, steps, terra },
) {
  const route = `/api/session/${sessionID}`;
  const wait = () => api("POST", `/api/experimental/session/${sessionID}/wait`);
  const status = async () =>
    (
      await api(
        "POST",
        `/api/rpc/${OM_RPC.id}/status?${new URLSearchParams({ "location[directory]": project })}`,
        { input: { sessionID } },
      )
    ).output;
  const owned = (entry) => entry.sessionID === sessionID;
  const recordOf = (kind) => (entry) =>
    owned(entry) && entry.event === "record" && entry.record.kind === kind;
  const reflectStarts = () => traces().filter(({ event }) => event === "reflect-start");
  const reflectFinishes = () =>
    traces().filter(({ event, kind }) => event === "generate" && kind === "reflect");
  await prompt(`Reply with READY. No tools. ${" ledger".repeat(2_700)}`);
  await prompt(`${SEED}. Reply with READY. No tools. ${" ledger".repeat(2_200)}`);
  const seeded = await until((entry) => owned(entry) && entry.event === "seed", "active seed");
  const { tokens: seededTokens } = seeded;
  assert.ok(seededTokens >= 39_000 && seededTokens <= 39_500);
  const deleted =
    lane === "L18b"
      ? await prompt("This is the turn to discard. Reply READY. No tools.")
      : undefined;
  const generated = await until(
    ({ event, kind, ok, model }) =>
      event === "generate" && kind === "reflect" && ok && model === terra,
    "successful Terra reflection",
  );
  const deadline = Date.now() + 10_000;
  let held = await status();
  while (held?.work.reflecting && Date.now() < deadline) {
    await delay(100);
    held = await status();
  }
  assert.ok(held, "OM status missing after the reflector completed");
  assert.equal(held.work.reflecting, undefined, "Reflector did not settle");
  assert.equal(held.memoryTokens, seededTokens);
  assert.deepEqual(reflectFinishes(), [generated]);
  const [started] = reflectStarts();
  assert.equal(reflectStarts().length, 1);
  assert.equal(started.model, terra);
  assert.equal(traces().filter(recordOf("reflection")).length, 0, "Reflection was not held");

  if (deleted) {
    assert.notEqual(deleted.id, seeded.anchor);
    assert.ok(!traces().some((entry) => recordOf("activation")(entry) || recordOf("chunk")(entry)));
    const staged = await api("POST", `${route}/revert/stage`, {
      messageID: deleted.id,
      files: false,
    });
    assert.equal(staged.messageID, deleted.id);
  }

  await api("POST", `${route}/compact`, {});
  await wait();
  const [checkpoint] = await api("GET", `${route}/context`);
  assert.ok(checkpoint?.type === "compaction" && checkpoint.status === "completed");
  const manual = traces().find((entry) => owned(entry) && entry.event === "prepare-start");
  assert.equal(manual?.reason, "manual");
  assert.equal(manual.checkpoint, checkpoint.id);
  assert.ok(checkpoint.metadata?.omPreparation, "Expected OM to prepare the real host checkpoint");
  if (deleted) {
    const rewind = await until(
      (entry) => owned(entry) && entry.event === "revert-withheld" && entry.to === deleted.id,
      "host revert committed before compaction",
    );
    const rows = await api("GET", `${route}/message?limit=50&order=asc`);
    assert.ok(
      rows.some(({ id }) => id === seeded.anchor),
      "The durable seed anchor was deleted",
    );
    assert.ok(!rows.some(({ id }) => id === deleted.id), "The reverted turn survived");
    const hooks = () => traces().filter((entry) => owned(entry) && entry.event === "hook").length;
    const before = hooks();
    await prompt(`${GROW}. Take a new direction. Reply DONE. No tools.`);
    assert.equal(hooks(), before + 1, "Expected only one post-revert model step");
    const { memoryTokens } = await status();
    assert.equal(
      traces().filter(recordOf("reflection")).length,
      0,
      "The held reflection published after a revert with a surviving anchor",
    );
    assert.ok(memoryTokens >= THRESHOLDS.reflectionTokens);
    assert.ok(memoryTokens < THRESHOLDS.reflectionBlockAfter);
    assert.ok(!traces().some((entry) => owned(entry) && entry.event === "rewind"));
    return {
      seededTokens,
      reflector: generated,
      rewind,
      retainedAnchor: seeded.anchor,
      activeAfterRewind: memoryTokens,
    };
  }

  await prompt("Reply with READY after compaction. No tools.");
  assert.equal(reflectStarts().length, 1, "Compaction restarted the held reflector");
  const after = await status();
  assert.ok(after.memoryTokens < THRESHOLDS.reflectionTokens);
  assert.equal(traces().filter(recordOf("reflection")).length, 0);

  await prompt(
    `${GROW}. Call om_fixture with bulk=true once for each batch 1 through 4 in order. Wait for each result before calling the next batch. Then reply DONE.`,
  );
  assert.deepEqual(
    traces()
      .filter((entry) => owned(entry) && entry.event === "fixture" && entry.bulk)
      .map(({ batch }) => batch),
    [1, 2, 3, 4],
  );
  if (!traces().some(recordOf("reflection"))) await prompt("Reply with DONE. No tools.");
  const entries = traces();
  const published = entries.filter(recordOf("reflection"));
  assert.equal(published.length, 1, "Expected one reflection publication");
  const [{ record }] = published;
  assert.equal(record.model, generated.model);
  assert.ok(Number.isInteger(record.level) && record.level >= 1 && record.level <= 4);
  const beforePublication = entries.slice(0, entries.indexOf(published[0]));
  const activation = beforePublication.find(
    (entry) => recordOf("activation")(entry) && entry.activeTokens >= THRESHOLDS.reflectionTokens,
  );
  assert.ok(activation, "No activation crossed the reflection threshold");
  const topUp = beforePublication.find(
    (entry) => owned(entry) && entry.event === "seed" && entry.step === 1,
  );
  assert.equal(activation.record.trigger, "threshold");
  assert.ok(activation.record.chunkIds.includes(topUp?.groups[0].id));
  assert.ok(activation.activeTokens < THRESHOLDS.reflectionBlockAfter);
  assert.deepEqual(
    beforePublication.filter(({ event }) => event === "reflect-start"),
    [started],
    "A second reflector started before publication",
  );
  const chunks = record.foldedChunkIds.map((id) => {
    const index = seeded.groups.findIndex((group) => group.id === id);
    assert.ok(index >= 0, `Published basis included non-seed chunk ${id}`);
    return { ...seeded.groups[index], observations: steps[0].groups[index] };
  });
  const extractors = filterObserverExtractors(composeReflectionExtractors({}), true);
  const input = buildReflectorPrompt(
    activeObservations({ chunks }),
    undefined,
    record.level,
    true,
    extractors,
  );
  const inputSha = createHash("sha256").update(input).digest("hex");
  assert.equal(
    inputSha,
    started.inputSha,
    "Published basis did not match the held reflector input",
  );
  return {
    seededTokens,
    checkpoint: checkpoint.id,
    crossedTokens: activation.activeTokens,
    reflector: generated,
    reflection: {
      model: record.model,
      level: record.level,
      basis: record.foldedChunkIds,
      inputSha,
    },
  };
}
