import { ProviderID } from "@opencode/ai";
import { expect, test, vi } from "vitest";
import { hostFrom } from "../host.ts";
import { memoryStorage, type ObservationText } from "../store.ts";
import type { RequestMessage } from "../units.ts";
import { bulk, CHILD, fixture, flushWork, MODEL, SID } from "./context-fixtures.ts";

const observed = { observations: "Observer receipt", observationTokens: 10 };
const activations = (f: ReturnType<typeof fixture>) =>
  f.store.records(SID).filter(({ kind }) => kind === "activation");

test("B55: prepare observes the read prefix and supplies the first uncovered row without tokens", async () => {
  const run = vi.fn(async () => observed);
  const f = fixture({ observer: { available: () => true, run } });
  const old = f.user(bulk(3_000));
  const answer = f.assistant(bulk(2_500));
  const keep = f.user(bulk(2_100));
  const result = await f.compact("check");
  const preparation = (await f.store.read(SID)).preparation;
  expect(result).toEqual({
    summary: expect.any(String),
    metadata: { keepID: keep, omPreparation: preparation?.id },
  });
  expect(run).toHaveBeenCalledTimes(1);
  expect(f.store.records(SID)).toMatchObject([
    { kind: "chunk", unitIds: [old, answer] },
    { kind: "preparation", keep, keepID: keep, checkpoint: "check" },
  ]);
});

test("B55: background prepare makes no model call and only uses ready chunks", async () => {
  const run = vi.fn(async () => observed);
  const f = fixture({ observer: { available: () => true, run } });
  const old = f.user(bulk(5_000));
  const keep = f.assistant();
  f.user("tail");
  await f.buffer("ready", [old], 5_000);
  expect((await f.compact())?.metadata?.keepID).toBe(keep);
  expect(run).not.toHaveBeenCalled();
  expect((await f.store.read(SID)).preparation).toMatchObject({ chunkIds: ["ready"] });
});

test("B55: the 40% window cap moves the cut earlier in token budget, but leaves the protected request raw in the host tail", async () => {
  const f = fixture({
    host: { inputWindow: async () => 1_000 },
    observer: { available: () => true, run: async () => observed },
  });
  const first = f.user(bulk(1_500));
  const old = f.assistant(bulk(1_000));
  const keep = f.user(bulk(500));
  f.assistant(bulk(500));
  expect((await f.compact("check"))?.metadata?.keepID).toBe(keep);
  expect(f.store.records(SID)[0]).toMatchObject({ kind: "chunk", unitIds: [first, old] });
});

test.each([false, true])(
  "B55/B17: prepare waits 60 seconds, retires only a late observer (late=%s)",
  async (late) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = Promise.withResolvers<ObservationText>();
    const run = vi
      .fn()
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValue(observed);
    const f = fixture({ observer: { available: () => true, run } });
    try {
      f.assistant(bulk(6_500));
      await f.send();
      await flushWork();
      const signal = run.mock.calls[0]?.[0]?.signal;
      const keep = f.user(bulk(2_100));
      const compacting = f.compact("check");
      await flushWork();
      await vi.advanceTimersByTimeAsync(59_999);
      expect(signal?.aborted).toBe(false);
      expect(run).toHaveBeenCalledTimes(1);
      if (late) await vi.advanceTimersByTimeAsync(1);
      else pending.resolve(observed);
      expect((await compacting)?.metadata?.keepID).toBe(keep);
      expect(signal?.aborted).toBe(late);
      expect(run).toHaveBeenCalledTimes(late ? 2 : 1);
      pending.resolve(observed);
      await flushWork();
      expect(f.store.records(SID).map(({ kind }) => kind)).toEqual(["chunk", "preparation"]);
    } finally {
      pending.resolve(observed);
      await f.dispose();
      vi.useRealTimers();
    }
  },
);

test("B55/B17: a slow window lookup does not extend the observer's 60 second wait", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const catalog = Promise.withResolvers<number>();
  const pending = Promise.withResolvers<ObservationText>();
  const started = Promise.withResolvers<AbortSignal>();
  const f = fixture({
    host: { inputWindow: () => catalog.promise },
    observer: {
      available: () => true,
      async run({ signal, mode }) {
        if (mode === "block") return observed;
        started.resolve(signal);
        return pending.promise;
      },
    },
  });
  try {
    f.assistant(bulk(6_500));
    await f.send();
    const signal = await started.promise;
    f.user(bulk(2_100));
    const compacting = f.compact("check");
    await flushWork();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(signal.aborted).toBe(true);
    catalog.resolve(200_000);
    expect(await compacting).toBeDefined();
  } finally {
    catalog.resolve(200_000);
    pending.resolve(observed);
    await f.dispose();
    vi.useRealTimers();
  }
});

test("B55/P5-4: observer failure or unavailable observer at the backstop leaves the host result unset", async () => {
  const failing = fixture({
    observer: {
      available: () => true,
      run: async () => {
        throw new Error("observer failed");
      },
    },
  });
  const unavailable = fixture();
  for (const f of [failing, unavailable]) {
    f.user(bulk(61_000));
    f.assistant();
    f.user(bulk(2_100));
    expect(await f.compact("check")).toBeUndefined();
    expect(f.store.records(SID)).toEqual([]);
  }
});

test("B55/P5-4: a read-only log leaves the host result unset", async () => {
  const storage = memoryStorage();
  await storage.set(`om/v1/${SID}/r/0000000000.01234567`, { v: 2, seq: 0 });
  const run = vi.fn(async () => observed);
  const f = fixture({ storage, observer: { available: () => true, run } });
  f.user(bulk(3_000));
  f.assistant();
  f.user(bulk(2_100));
  expect(await f.compact("check")).toBeUndefined();
  expect(run).not.toHaveBeenCalled();
  expect((await storage.scan({ prefix: `om/v1/${SID}/r/` })).entries).toHaveLength(1);
});

test("B55/P5-4: ready chunks below the backstop do not require an observer", async () => {
  const f = fixture();
  const old = f.user(bulk(61_000));
  const answer = f.assistant();
  const keep = f.user(bulk(2_100));
  await f.buffer("ready", [old, answer], 61_000);
  expect((await f.compact("check"))?.metadata?.keepID).toBe(keep);
  expect((await f.store.read(SID)).preparation?.chunkIds).toEqual(["ready"]);
});

test("B55/B52: a fork prepares with its visible copy of the first uncovered unit", async () => {
  const f = fixture();
  const keepID = "msg_00000000000000000000000000_7";
  const id = f.user(bulk(2_100));
  const message = f.raw[0];
  const fact = f.rows.get(id);
  if (!message || !fact || message.role !== "user") throw new Error("Missing fork fixture row");
  f.raw[0] = { ...message, id: keepID };
  f.rows.delete(id);
  f.rows.set(keepID, fact);
  await f.store.commit({
    sessionId: SID,
    anchor: id,
    at: f.now,
    seen: [[id, "user", f.now]],
    change: {
      kind: "fork",
      from: "ses_source",
      boundary: { type: "through", messageID: id },
      aliases: [[keepID, id]],
      ancestry: [{ sessionID: "ses_source", aliases: [[id, id]] }],
      records: [],
    },
  });
  expect((await f.compact("check"))?.metadata?.keepID).toBe(keepID);
  expect((await f.store.read(SID)).preparation).toMatchObject({ keep: id, keepID });
});

test("B53: child compaction leaves the host result unset without reading memory", async () => {
  const rows = vi.fn(async () => new Map());
  const f = fixture({ host: { rows } });
  f.user();
  expect(await f.compact("check", { sessionID: CHILD })).toBeUndefined();
  expect(rows).not.toHaveBeenCalled();
});

test("B56/L9: only an owned failed checkpoint aborts an in-flight preparation", async () => {
  const pending = Promise.withResolvers<ObservationText>();
  const started = Promise.withResolvers<AbortSignal>();
  const f = fixture({
    host: { owns: async (_, location) => location?.directory === "owner" },
    observer: {
      available: () => true,
      run({ signal }) {
        started.resolve(signal);
        return pending.promise;
      },
    },
  });
  f.user(bulk(5_000));
  f.assistant();
  f.user(bulk(2_100));
  const compacting = f.compact("check");
  const signal = await started.promise;
  await f.compactionFailed(SID, "check", { directory: "elsewhere" });
  await f.compactionFailed(SID, "earlier", { directory: "owner" });
  expect(signal.aborted).toBe(false);
  await f.compactionFailed(SID, "check", { directory: "owner" });
  expect(signal.aborted).toBe(true);
  pending.resolve(observed);
  expect(await compacting).toBeUndefined();
  expect(f.store.records(SID)).toEqual([]);
});

test("§6.7 gate 1/B55: prepare, ordinary request, then reuse publishes once before stale discard", async () => {
  const f = fixture();
  const old = f.user(bulk(5_000));
  f.assistant();
  await f.buffer("reused", [old], 5_000);
  const result = await f.compact();
  expect(result?.metadata?.omPreparation).toEqual(expect.any(String));
  f.user("Intervening request");
  await f.send();
  expect(activations(f)).toEqual([]);
  f.assistant();
  f.finishCompaction("reused-checkpoint", result?.metadata);
  f.user("After reuse");
  expect(JSON.stringify((await f.send()).messages)).toContain("Memory reused");
  await f.send();
  expect(activations(f)).toMatchObject([
    {
      trigger: "compaction",
      preparation: result?.metadata?.omPreparation,
      anchor: "reused-checkpoint",
    },
  ]);
  expect(f.store.records(SID).map(({ kind }) => kind)).toEqual([
    "chunk",
    "preparation",
    "activation",
  ]);
});

test("§6.7 gate 2/B56/L9: prepare then cancel writes no activation and leaves chunks for B15", async () => {
  const f = fixture({ observer: { available: () => true, run: async () => observed } });
  f.user(bulk(3_000));
  f.assistant();
  f.user(bulk(2_100));
  const before = (await f.send()).messages;
  const result = await f.compact("cancelled-checkpoint");
  expect(result?.metadata?.omPreparation).toEqual(expect.any(String));
  f.finishCompaction("cancelled-checkpoint");
  expect((await f.send()).messages).toEqual(before);
  expect(activations(f)).toEqual([]);
  expect((await f.store.read(SID)).engine.buffered).toHaveLength(1);
  f.assistant();
  f.advance(11 * 60_000);
  f.user("New run after TTL");
  await f.send();
  expect(activations(f)).toMatchObject([{ trigger: "ttl" }]);
});

test("B60: compacting clears after a cancelled compaction", async () => {
  const f = fixture({ observer: { available: () => true, run: async () => observed } });
  f.user(bulk(3_000));
  f.assistant();
  f.user(bulk(2_100));
  const result = await f.compact("cancelled-checkpoint");
  expect(result?.metadata?.omPreparation).toEqual(expect.any(String));
  f.finishCompaction("cancelled-checkpoint");

  expect.soft((await f.status(SID)).work.compacting).toBe(false);
  f.user("Continue after cancellation");
  await f.send();
  expect((await f.store.read(SID)).preparation).toMatchObject({ published: false });
  expect((await f.status(SID)).work.compacting).toBe(false);
});

test("B60: compacting is false after a restart with an unpublished preparation", async () => {
  const storage = memoryStorage();
  const first = fixture({
    storage,
    observer: { available: () => true, run: async () => observed },
  });
  first.user(bulk(3_000));
  first.assistant();
  first.user(bulk(2_100));
  const result = await first.compact("unpublished-checkpoint");
  expect(result?.metadata?.omPreparation).toEqual(expect.any(String));
  await first.dispose();

  const restarted = fixture({ storage });
  expect((await restarted.store.read(SID)).preparation).toMatchObject({ published: false });
  expect((await restarted.status(SID)).work.compacting).toBe(false);
});

test.each([{}, { omPreparation: "other" }])(
  "§6.7/B55: a new checkpoint with different or absent omPreparation settles without activation (%o)",
  async (metadata) => {
    const f = fixture();
    const old = f.user(bulk(5_000));
    f.assistant();
    await f.buffer("stale", [old], 5_000);
    const result = await f.compact();
    expect(result?.metadata?.omPreparation).toEqual(expect.any(String));
    f.finishCompaction("other-checkpoint", metadata);
    f.user("After unrelated compaction");
    await f.send();
    expect(activations(f)).toEqual([]);
    expect(f.store.records(SID).at(-1)).toMatchObject({ kind: "discard", chunkIds: ["stale"] });
  },
);

test("B55: two completed checkpoints before a primary request carry unpublished observations forward", async () => {
  const f = fixture({ observer: { available: () => true, run: async () => observed } });
  f.user(bulk(3_000));
  f.assistant();
  f.user(bulk(2_100));
  const first = await f.compact("first-checkpoint");
  f.finishCompaction("first-checkpoint", first?.metadata);
  f.user("Between checkpoints");
  f.assistant();
  const second = await f.compact("second-checkpoint");
  f.finishCompaction("second-checkpoint", second?.metadata);
  f.user("After two compactions");
  expect(JSON.stringify((await f.send()).messages)).toContain("Observer receipt");
  expect(activations(f)).toMatchObject([
    { trigger: "compaction", preparation: second?.metadata?.omPreparation },
  ]);
});

test("B55: an older checkpoint is observed before the host drops its text from the retained tail", async () => {
  const run = vi.fn(async () => observed);
  const f = fixture({ observer: { available: () => true, run } });
  f.finishCompaction("older-checkpoint", {});
  const keep = f.user("Short next request");
  f.assistant("Short answer");
  expect((await f.compact("new-checkpoint"))?.metadata?.keepID).toBe(keep);
  expect(f.store.records(SID)[0]).toMatchObject({
    kind: "chunk",
    unitIds: ["older-checkpoint"],
  });
  expect(run).toHaveBeenCalledTimes(1);
});

test("B55/P5-4: the host takes over if an older checkpoint cannot be observed or retained", async () => {
  const f = fixture();
  f.finishCompaction("older-checkpoint", {});
  f.user("Short next request");
  f.assistant("Short answer");
  expect(await f.compact("new-checkpoint")).toBeUndefined();
  expect(f.store.records(SID)).toEqual([]);
});

test("B60/B55/P5-4: an id-less native checkpoint leaves compaction to the host", async () => {
  const trace = vi.fn();
  const f = fixture({ trace, observer: { available: () => true, run: async () => observed } });
  const encrypted = {
    role: "assistant",
    content: [
      { type: "compaction", provider: ProviderID.make(MODEL.providerID), encrypted: "opaque" },
    ],
  } satisfies RequestMessage;
  const unused = () => {
    throw new Error("Not a row dependency");
  };
  const host = hostFrom({
    session: {
      context: async () => [
        {
          id: "msg_native",
          type: "compaction",
          status: "completed",
          reason: "auto",
          time: { created: f.now },
          model: MODEL,
          summary: "",
          native: { messages: [encrypted] },
        },
      ],
      get: unused,
      list: unused,
    },
    model: { list: unused },
  });
  for (const [id, fact] of await host.rows(SID)) f.rows.set(id, fact);
  f.raw.push(encrypted);
  f.user("Short next request");
  f.assistant("Short answer");
  expect(await f.compact("check")).toBeUndefined();
  expect(f.store.records(SID)).toEqual([]);
  expect((await f.status(SID)).lastFailure).toMatchObject({
    stage: "compaction",
    code: "COMPACTION_NATIVE_CHECKPOINT",
    reason: expect.any(String),
  });
  expect(trace).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "model-error",
      reason: "native-checkpoint",
    }),
  );
});

test("B60/B55/P5-4: uncovered older rows over the window cap leave compaction to the host below the backstop", async () => {
  const f = fixture({ host: { inputWindow: async () => 8_000 } });
  f.user(bulk(10_000));
  f.assistant("Short answer");
  f.user("Short newest request");
  expect(await f.compact("check")).toBeUndefined();
  expect(f.store.records(SID)).toEqual([]);
  expect((await f.status(SID)).lastFailure).toMatchObject({
    stage: "compaction",
    code: "COMPACTION_RETAINED_TAIL_OVER_CAP",
    reason: expect.any(String),
  });
});

test("B55: the window cap does not cut an oversized protected request", async () => {
  const f = fixture({ host: { inputWindow: async () => 8_000 } });
  const keepID = f.user(bulk(4_000));
  expect((await f.compact("check"))?.metadata?.keepID).toBe(keepID);
});
