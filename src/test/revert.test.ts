import { expect, test, vi } from "vitest";
import { parseActivationConfig } from "../activation-config.ts";
import type { ObservationText } from "../store.ts";
import type { RequestMessage } from "../units.ts";
import { bulk, fixture, flushWork, requestEvent, SID } from "./context-fixtures.ts";

function memory(messages: readonly RequestMessage[]) {
  const part = messages[0]?.content[0];
  return part?.type === "text" && part.text.startsWith("<observational-memory>")
    ? part.text
    : undefined;
}

async function publish(
  f: ReturnType<typeof fixture>,
  id: string,
  unitIds: string[],
  observationTokens = 100,
) {
  await f.buffer(id, unitIds, 100, observationTokens);
  const anchor = f.raw.at(-1)?.id ?? "fixture";
  return f.store.commit({
    sessionId: SID,
    at: f.now,
    anchor,
    change: {
      kind: "activate",
      chunkIds: [id],
      trigger: "block",
      visibleUnits: [],
      hostState: {
        asOf: new Date(f.now).toISOString(),
        todos: [{ content: `Todo at ${id}`, status: "pending" }],
      },
    },
  });
}

function cut(f: ReturnType<typeof fixture>, to: string) {
  f.raw.splice(f.raw.findIndex(({ id }) => id === to));
  let remove = false;
  for (const id of f.rows.keys()) {
    if (id === to) remove = true;
    if (remove) f.rows.delete(id);
  }
}

function rewinds(f: ReturnType<typeof fixture>) {
  return f.store.records(SID).filter(({ kind }) => kind === "rewind");
}

function installCheckpoint(f: ReturnType<typeof fixture>) {
  f.advance(10);
  const checkpoint = f.user("Host checkpoint", "injected");
  f.rows.set(checkpoint, { kind: "injected", type: "compaction", goal: false, createdAt: f.now });
  f.raw.splice(0, f.raw.length - 1);
  for (const id of f.rows.keys()) if (id !== checkpoint) f.rows.delete(id);
}

async function twoBlocks(options?: Parameters<typeof fixture>[0]) {
  const f = fixture(options);
  const ask = f.user();
  const before = f.assistant();
  const initial = await publish(f, "alpha", [ask, before]);
  const first = memory((await f.send()).messages);
  expect(first).toContain("Memory alpha");
  expect(first).toContain("Todo at alpha");
  f.advance(10);
  const boundary = f.user("Revert this request");
  const later = f.assistant();
  await publish(f, "beta", [boundary, later]);
  expect(memory((await f.send()).messages)).toContain("Memory beta");
  expect(memory((await f.send()).messages)).toContain("Todo at beta");
  return { f, boundary, initial, first };
}

test("B51: history alone restores the revert-point block before the next projection (event never delivered)", async () => {
  const { f, boundary, first } = await twoBlocks();
  cut(f, boundary);
  f.user("New direction");
  expect(memory((await f.send()).messages)).toBe(first);
  expect(rewinds(f)).toMatchObject([{ to: boundary, source: "history" }]);
});

test("B51: a late revert event is a no-op and post-revert buffering still commits", async () => {
  const work = Promise.withResolvers<ObservationText>();
  const started = Promise.withResolvers<AbortSignal>();
  const { f, boundary, first } = await twoBlocks({
    observer: {
      available: () => true,
      run({ signal }) {
        started.resolve(signal);
        return work.promise;
      },
    },
  });
  cut(f, boundary);
  f.user("New direction");
  const after = f.tool(42_000);
  expect(memory((await f.send()).messages)).toBe(first);
  const signal = await started.promise;
  await f.revert(SID, boundary);
  expect(signal.aborted).toBe(false);
  work.resolve({ observations: "Post-revert observation", observationTokens: 100 });
  await flushWork();
  expect(rewinds(f)).toMatchObject([{ source: "history" }]);
  expect(f.store.records(SID).at(-1)).toMatchObject({ kind: "chunk", anchor: after });
});

test("B51: an early event rewinds once; the next hook writes no second rewind", async () => {
  const { f, boundary, first } = await twoBlocks();
  cut(f, boundary);
  await f.revert(SID, boundary);
  expect(rewinds(f)).toMatchObject([{ to: boundary, source: "event" }]);
  f.user("New direction");
  expect(memory((await f.send()).messages)).toBe(first);
  expect(rewinds(f)).toHaveLength(1);
});

test("B51: a rewind still discards the buffered reflection", async () => {
  let available = true;
  const run = vi.fn(async () => ({
    observations: "Consolidated on the old branch",
    observationTokens: 5_000,
  }));
  const f = fixture({ reflector: { available: () => available, run } });
  await publish(f, "retained", [f.user(), f.assistant()], 20_100);
  f.advance(10);
  const boundary = f.user("Old direction");
  await publish(f, "old", [boundary, f.assistant()]);
  await f.send();
  await flushWork();
  expect(run).toHaveBeenCalledTimes(1);

  available = false;
  cut(f, boundary);
  f.advance(10);
  f.user("New direction");
  expect(memory((await f.send()).messages)).toContain("Memory retained");
  expect(rewinds(f)).toMatchObject([{ to: boundary, source: "history" }]);

  await publish(f, "replacement", [f.assistant()], 20_000);
  f.user("Continue");
  const projected = memory((await f.send()).messages);
  expect(projected).toContain("Memory replacement");
  expect(projected).not.toContain("Consolidated on the old branch");
  expect(f.store.records(SID)).not.toContainEqual(expect.objectContaining({ kind: "reflection" }));
});

test.each([
  { hook: "context", held: false },
  { hook: "context", held: true },
  { hook: "compaction", held: false },
  { hook: "compaction", held: true },
])(
  "B51: a revert past the durable anchor discards the pending buffered reflection ($hook, held=$held)",
  async ({ hook, held }) => {
    const work = Promise.withResolvers<ObservationText>();
    const started = Promise.withResolvers<AbortSignal>();
    let available = true;
    const f = fixture({
      reflector: {
        available: () => available,
        run({ signal }) {
          started.resolve(signal);
          return work.promise;
        },
      },
    });
    const old = { observations: "Old job on the deleted branch", observationTokens: 5_000 };
    try {
      const ask = f.user();
      const anchor = f.assistant();
      await publish(f, "retained", [ask, anchor], 20_100);
      f.advance(10);
      const boundary = f.user("Deleted request");
      await f.send();
      const signal = await started.promise;
      expect((await f.store.read(SID)).lastAnchor).toBe(anchor);
      available = false;
      if (held) {
        work.resolve(old);
        await flushWork();
      }

      cut(f, boundary);
      if (hook === "compaction") {
        await f.compaction({ ...requestEvent(f.raw), result: { summary: "Host checkpoint" } });
        installCheckpoint(f);
      } else {
        await f.send();
      }
      if (!held) expect.soft(signal.aborted).toBe(true);
      work.resolve(old);
      await flushWork();

      f.advance(10);
      f.user("New direction");
      await publish(f, "replacement", [f.assistant()], 20_000);
      f.user("Continue");
      const projected = memory((await f.send()).messages);
      expect(projected).toContain("Memory replacement");
      expect.soft(projected).not.toContain(old.observations);
      expect
        .soft(f.store.records(SID))
        .not.toContainEqual(expect.objectContaining({ kind: "reflection" }));
      expect(rewinds(f)).toEqual([]);
    } finally {
      work.resolve(old);
      await f.dispose();
    }
  },
);

test("B51: a compaction window is not a revert", async () => {
  const { f } = await twoBlocks();
  f.advance(10);
  const checkpoint = f.user("Checkpoint", "injected");
  f.rows.set(checkpoint, { kind: "injected", type: "compaction", goal: false, createdAt: f.now });
  f.raw.splice(0, f.raw.length - 1);
  for (const id of f.rows.keys()) if (id !== checkpoint) f.rows.delete(id);
  expect(memory((await f.send()).messages)).toContain("Memory beta");
  expect(rewinds(f)).toEqual([]);
});

test("B51: manual compaction reconciles a committed revert before it hides the deleted rows", async () => {
  const { f, boundary, first } = await twoBlocks();
  cut(f, boundary);
  const compaction = { ...requestEvent(f.raw), result: { summary: "Host checkpoint" } };
  await f.compaction(compaction);
  expect(compaction.result).toEqual({ summary: "Host checkpoint" });

  installCheckpoint(f);
  f.user("First prompt after compacting");
  expect(memory((await f.send()).messages)).toBe(first);
  expect(rewinds(f)).toMatchObject([{ to: boundary, source: "history" }]);
});

test("B71: off compaction reconciles a committed revert before the host checkpoint hides it", async () => {
  const run = vi.fn(async () => ({
    observations: "Unexpected observation",
    observationTokens: 10,
  }));
  const { f, boundary, first } = await twoBlocks({
    activation: parseActivationConfig({ activationByAgent: { plan: { enabled: false } } }),
    host: { agentOf: async () => "plan" },
    observer: { available: () => true, run },
  });
  cut(f, boundary);
  const compaction = { ...requestEvent(f.raw), result: { summary: "Host checkpoint" } };
  await f.compaction(compaction);
  expect(compaction.result).toEqual({ summary: "Host checkpoint" });
  expect(rewinds(f)).toMatchObject([{ to: boundary, source: "history" }]);
  expect(run).not.toHaveBeenCalled();

  installCheckpoint(f);
  f.user("First prompt after compacting");
  const reenabled = await f.send({
    agent: "build" as ReturnType<typeof requestEvent>["agent"],
  });
  expect(memory(reenabled.messages)).toBe(first);
  expect(memory(reenabled.messages)).not.toContain("Memory beta");
});

test("B71: off context reconciles a committed revert and projects the restored memory", async () => {
  const run = vi.fn(async () => ({
    observations: "Unexpected observation",
    observationTokens: 10,
  }));
  const { f, boundary, first } = await twoBlocks({
    activation: parseActivationConfig({ activationByAgent: { plan: { enabled: false } } }),
    host: { agentOf: async () => "plan" },
    observer: { available: () => true, run },
  });
  cut(f, boundary);
  f.user("New direction");
  const event = await f.send({ agent: "plan" as ReturnType<typeof requestEvent>["agent"] });
  expect(rewinds(f)).toMatchObject([{ to: boundary, source: "history" }]);
  expect(memory(event.messages)).toBe(first);
  expect(memory(event.messages)).not.toContain("Memory beta");
  expect(run).not.toHaveBeenCalled();
});

test.each([false, true])(
  "B51: revert then manual compaction retires pending observation without a durable rewind (surviving anchor=%s)",
  async (survivingAnchor) => {
    const work = Promise.withResolvers<ObservationText>();
    const started = Promise.withResolvers<AbortSignal>();
    const f = fixture({
      observer: {
        available: () => true,
        run({ signal }) {
          started.resolve(signal);
          return work.promise;
        },
      },
    });
    const kept = f.user("Retained request");
    if (survivingAnchor) await publish(f, "retained", [kept]);
    const { section } = await f.store.read(SID);

    f.advance(10);
    const boundary = f.user("Deleted request");
    const tip = f.tool(42_000);
    await f.send();
    const signal = await started.promise;
    cut(f, boundary);
    await f.compaction(requestEvent(f.raw));
    expect.soft(signal.aborted).toBe(true);

    work.resolve({
      observations: "Observation from the deleted request",
      observationTokens: 100,
    });
    await flushWork();
    installCheckpoint(f);
    f.user("First prompt after compacting");
    await f.send();
    const records = f.store.records(SID);
    expect
      .soft(records)
      .not.toContainEqual(expect.objectContaining({ kind: "chunk", anchor: tip }));
    expect.soft((await f.store.read(SID)).section).toEqual(section);
    await f.dispose();
  },
);

test("B51: an assistant row hidden by the request model is not a deletion", async () => {
  const { f } = await twoBlocks();
  const event = await f.send({ messages: f.raw.slice(0, -1) });
  expect(memory(event.messages)).toContain("Memory beta");
  expect(rewinds(f)).toEqual([]);
});

test("B51: revert to an unindexed checkpoint window is detected from history with the event withheld", async () => {
  const f = fixture();
  const ask = f.user();
  const first = await publish(f, "alpha", [ask]);
  const before = memory((await f.send()).messages);
  f.advance(10);
  const checkpoint = f.user("Unindexed checkpoint", "injected");
  f.rows.set(checkpoint, { kind: "injected", type: "compaction", goal: false, createdAt: f.now });
  f.advance(10);
  const boundary = f.user("Revert this request");
  const later = f.assistant();
  f.raw.splice(0, 1);
  f.rows.delete(ask);
  await f.store.commit({
    sessionId: SID,
    at: f.now,
    anchor: later,
    seen: [
      [boundary, "user", f.now],
      [later, "assistant", f.now],
    ],
    change: {
      kind: "reflect",
      visibleUnits: [],
      candidate: {
        id: "folded",
        basis: { chunkIds: first.section?.chunks.map(({ id }) => id) ?? [] },
        observations: "Folded after checkpoint",
        observationTokens: 10,
      },
    },
  });
  expect(memory((await f.send()).messages)).toContain("Folded after checkpoint");
  cut(f, boundary);
  f.user("New direction");
  expect(memory((await f.send()).messages)).toBe(before);
  expect(rewinds(f)).toMatchObject([{ to: boundary, source: "history" }]);
});

test("B51: revert into a folded reflection restores the pre-reflection block", async () => {
  const { f, boundary, first } = await twoBlocks();
  const anchor = f.raw.at(-1)?.id ?? "fixture";
  await f.store.commit({
    sessionId: SID,
    at: f.now,
    anchor,
    change: {
      kind: "reflect",
      visibleUnits: [],
      candidate: {
        id: "fold",
        basis: { chunkIds: ["alpha", "beta"] },
        observations: "Folded alpha and beta",
        observationTokens: 10,
      },
    },
  });
  expect(memory((await f.send()).messages)).toContain("Folded alpha and beta");
  cut(f, boundary);
  f.user("New direction");
  expect(memory((await f.send()).messages)).toBe(first);
  expect((await f.store.read(SID)).section?.reflection).toBeUndefined();
});

test.each([false, true])(
  "B51: a stale background result after a revert is dropped (result committed before detection=%s)",
  async (landFirst) => {
    const work = Promise.withResolvers<ObservationText>();
    const started = Promise.withResolvers<AbortSignal>();
    const run = vi.fn(({ signal }: { signal: AbortSignal }) => {
      started.resolve(signal);
      return work.promise;
    });
    const { f, boundary, initial, first } = await twoBlocks({
      observer: { available: () => true, run },
    });
    f.advance(10);
    f.user();
    f.tool(bulk(42_000));
    await f.send();
    const signal = await started.promise;
    const land = () => work.resolve({ observations: "Stale work", observationTokens: 100 });
    if (landFirst) {
      land();
      await flushWork();
      expect((await f.store.read(SID)).engine.buffered).toHaveLength(1);
    }
    cut(f, boundary);
    f.user("New direction");
    expect(memory((await f.send()).messages)).toBe(first);
    if (!landFirst) {
      expect(signal.aborted).toBe(true);
      land();
      await flushWork();
    }
    expect(rewinds(f)).toMatchObject([{ source: "history" }]);
    const snapshot = await f.store.read(SID);
    expect(snapshot.engine).toEqual(initial.engine);
    expect(snapshot.section).toEqual(initial.section);
  },
);

test("B51: a revert event for another location's session is ignored", async () => {
  const { f, boundary } = await twoBlocks({ host: { owns: async () => false } });
  cut(f, boundary);
  await f.revert(SID, boundary);
  expect(rewinds(f)).toEqual([]);
});

test("B51: cleanup drains admitted writes and refuses subsequent work", async () => {
  const written = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let delay = false;
  const f = fixture({
    store: (store) => ({
      ...store,
      async commit(input, onReload) {
        if (delay) {
          written.resolve();
          await release.promise;
        }
        return store.commit(input, onReload);
      },
    }),
  });
  const ask = f.user(bulk(47_000));
  f.assistant();
  f.user();
  await f.buffer("buffered", [ask], 47_000);
  delay = true;
  const send = f.send();
  await written.promise;
  let drained = false;
  const cleanup = f.dispose().then(() => {
    drained = true;
  });
  await flushWork();
  expect(drained).toBe(false);
  expect(f.store.records(SID).map(({ kind }) => kind)).toEqual(["chunk"]);
  release.resolve();
  await cleanup;
  await send;
  expect(f.store.records(SID).map(({ kind }) => kind)).toEqual(["chunk", "activation"]);
  expect((await f.send()).messages).toEqual(f.raw);
});
