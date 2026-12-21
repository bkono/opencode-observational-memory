import { expect, test, vi } from "vitest";
import { computeStatus } from "../engine/index.ts";
import { timeFormats } from "../projection.ts";
import { indexTranscript, transcriptTape } from "../units.ts";
import { bulk, CHILD, fixture, flushWork, SID } from "./context-fixtures.ts";

async function activeMemory(f: ReturnType<typeof fixture>) {
  const old = f.user("Old request");
  f.assistant("Old answer");
  const anchor = f.user("Next request");
  await f.buffer("active", [old], 10, 120);
  await f.store.commit({
    sessionId: SID,
    anchor,
    at: f.now,
    change: { kind: "activate", chunkIds: ["active"], trigger: "threshold", visibleUnits: [] },
  });
}

test("B60: status before a hook reads stored memory without computing pending tokens", async () => {
  const f = fixture();
  await activeMemory(f);
  expect(await f.status(SID)).toMatchObject({
    memoryTokens: 120,
    pendingTokens: null,
    unbufferedTokens: null,
  });
});

test("B60: shaped status uses computeStatus on the projected engine and needs no additional store read", async () => {
  const read = vi.fn();
  const f = fixture({
    store: (store) => ({
      ...store,
      read(id) {
        read();
        return store.read(id);
      },
      inspect(id) {
        read();
        return store.inspect(id);
      },
      refresh(id, onReload) {
        read();
        return store.refresh(id, onReload);
      },
    }),
  });
  await activeMemory(f);
  f.assistant(bulk(123));
  await f.send();
  const { engine } = await f.store.read(SID);
  const { units } = indexTranscript(
    transcriptTape(f.raw),
    f.rows,
    timeFormats("UTC").timestamp,
    new Map(),
    { observedUnitIds: engine.observedUnitIds, memo: new Map() },
  );
  const { pendingTokens, unbufferedTokens } = computeStatus(units, engine);
  read.mockClear();
  expect(await f.status(SID)).toMatchObject({
    pendingTokens,
    unbufferedTokens,
    bufferedChunks: engine.buffered.length,
    memoryTokens: engine.observationTokens,
  });
  expect(read).not.toHaveBeenCalled();
});

test("B60: ownership and the child gate are cached until the session moves", async () => {
  let directory = "/fixture";
  const owns = vi.fn(async (id) => id === CHILD || directory === "/fixture");
  const parentOf = vi.fn(async (id) => (id === CHILD ? SID : undefined));
  const f = fixture({ host: { owns, parentOf, directoryOf: async () => directory } });
  expect(await Promise.all([f.scope(SID), f.scope(SID)])).toEqual([
    { kind: "primary" },
    { kind: "primary" },
  ]);
  expect(await f.scope(CHILD)).toEqual({ kind: "subagent" });
  expect(await f.scope(CHILD)).toEqual({ kind: "subagent" });
  expect(owns).toHaveBeenCalledTimes(2);
  expect(parentOf).toHaveBeenCalledTimes(2);
  directory = "/moved";
  f.placementChanged(SID);
  expect(await f.scope(SID)).toEqual({ kind: "wrong_location", directory });
  expect(parentOf).toHaveBeenCalledTimes(2);
});

test("B60: a model-chain change re-emits status for every opened session", async () => {
  let available = ["fixture/primary"];
  const changed = vi.fn();
  const f = fixture({
    changed,
    models: () => ({
      chain: ["fixture/primary", "fixture/fallback"],
      available,
      reason: undefined,
    }),
  });
  const other = "ses_other";
  await f.status(SID);
  await f.status(other);
  available = ["fixture/fallback"];
  f.advance(1);
  f.modelsChanged();
  expect(changed.mock.calls.map(([id]) => id)).toEqual([SID, other]);
  for (const id of [SID, other]) {
    expect(await f.status(id)).toMatchObject({ at: f.now, models: { available } });
  }
});

test("B60: a compaction failure survives a shape and clears when compaction prepares successfully", async () => {
  const pending = Promise.withResolvers<number>();
  const window = vi
    .fn()
    .mockRejectedValueOnce(new Error("Private details"))
    .mockReturnValueOnce(pending.promise);
  const f = fixture({ host: { inputWindow: window } });
  f.user("Checkpoint this");
  await f.compact("failed");
  f.finishCompaction("failed");
  await f.send();
  expect((await f.status(SID))?.lastFailure).toMatchObject({
    stage: "compaction",
    code: "COMPACTION_PREPARATION_FAILED",
    reason: expect.any(String),
  });
  const prepare = f.compact("prepared");
  await flushWork();
  expect((await f.status(SID))?.work.compacting).toBe(true);
  pending.resolve(100_000);
  const result = await prepare;
  expect(result?.metadata?.omPreparation).toBeDefined();
  const prepared = await f.status(SID);
  if (!prepared) throw new Error("Expected status");
  expect(prepared.work.compacting).toBe(false);
  expect(prepared.lastFailure).toBeUndefined();
  f.finishCompaction("prepared", result?.metadata);
  f.user("After compaction");
  await f.send();
  expect((await f.status(SID))?.work.compacting).toBe(false);
});

test("B62: observations returns the active text that the projection injects", async () => {
  const f = fixture();
  await activeMemory(f);
  const buffered = f.assistant("Still buffered");
  await f.buffer("buffered", [buffered], 10, 300);
  const { messages } = await f.send();
  const part = messages[0]?.content[0];
  const injected =
    part?.type === "text" && /<observations>\n([\s\S]+?)\n<\/observations>/.exec(part.text)?.[1];
  expect(injected).toBeTruthy();
  expect(await f.observations(SID)).toEqual({ text: injected, tokens: 120 });
});
