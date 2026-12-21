import type { SessionContext } from "@opencode/plugin/promise/session";
import { estimateTokenCount } from "tokenx";
import { expect, test, vi } from "vitest";
import { parseActivationConfig } from "../activation-config.ts";
import {
  decideProfileStep,
  OBSERVER_BATCH_TOKENS,
  planProfileBlocking,
  safetyBudget,
  THRESHOLDS,
} from "../engine/index.ts";
import type { ObserveInput } from "../observer.ts";
import { bulk, fixture, flushWork, MODEL, SID, text } from "./context-fixtures.ts";
import { assistant, chunk, OPEN, read, user, withState } from "./engine-fixtures.ts";

const profile = { pendingTokens: 100_000, atWakeOnly: true };
const wake = { now: 2, lastActivityAt: 1, cacheTtlMs: 100 };

test("B70: only configured agent names receive a valid higher threshold or wake-only mode", () => {
  const config = parseActivationConfig({
    activationByAgent: {
      leader: profile,
      builder: { atWakeOnly: true },
      ordinary: {},
      invalid: { pendingTokens: 10 },
    },
  });
  expect(config.resolve("leader")).toEqual({ enabled: true, profile });
  expect(config.resolve("builder")).toEqual({
    enabled: true,
    profile: { pendingTokens: 30_000, atWakeOnly: true },
  });
  expect(config.resolve("ordinary")).toEqual({ enabled: true });
  expect(config.resolve("invalid")).toEqual({ enabled: true });
  expect(config.resolve("constructor")).toEqual({ enabled: true });
});

test("B72: midTurnTokens is parsed per agent and can create a profile alone", () => {
  const config = parseActivationConfig({
    activationByAgent: {
      lead: { pendingTokens: 100_000, atWakeOnly: true, midTurnTokens: 175_000 },
      ceilingOnly: { midTurnTokens: 175_000 },
      unchanged: { pendingTokens: 100_000, atWakeOnly: true },
      ordinary: {},
    },
  });
  expect(config.resolve("lead")).toEqual({
    enabled: true,
    profile: { pendingTokens: 100_000, atWakeOnly: true, midTurnTokens: 175_000 },
  });
  expect(config.resolve("ceilingOnly")).toEqual({
    enabled: true,
    profile: { pendingTokens: 30_000, atWakeOnly: false, midTurnTokens: 175_000 },
  });
  expect(config.resolve("unchanged")).toEqual({
    enabled: true,
    profile: { pendingTokens: 100_000, atWakeOnly: true },
  });
  expect(config.resolve("ordinary")).toEqual({ enabled: true });
});

test("B72: midTurnTokens equal to pendingTokens is accepted", () => {
  const config = parseActivationConfig({
    activationByAgent: {
      lead: { pendingTokens: 175_000, atWakeOnly: true, midTurnTokens: 175_000 },
    },
  });
  expect(config.resolve("lead")).toEqual({
    enabled: true,
    profile: { pendingTokens: 175_000, atWakeOnly: true, midTurnTokens: 175_000 },
  });
});

test("B72: invalid midTurnTokens entries are ignored with the stderr line", () => {
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const cases = [
    { pendingTokens: 100_000, midTurnTokens: 29_999 },
    { pendingTokens: 100_000, midTurnTokens: 50_000 },
    { pendingTokens: 100_000, midTurnTokens: 175_000.5 },
  ];
  try {
    for (const entry of cases) {
      stderr.mockClear();
      const config = parseActivationConfig({ activationByAgent: { lead: entry } });
      expect(config.resolve("lead")).toEqual({ enabled: true });
      expect(stderr.mock.calls.map(([line]) => line)).toContain(
        '[opencode-om] ignored invalid activation override for "lead"\n',
      );
    }
  } finally {
    stderr.mockRestore();
  }
});

test("B72: safetyBudget applies the lower of the window limit and midTurnTokens, less overhead", () => {
  expect(safetyBudget(272_000, 2_000, 175_000)).toBe(173_000);
  expect(safetyBudget(272_000, 2_000, 300_000)).toBe(215_600);
  expect(safetyBudget(128_000, 3_000, 175_000)).toBe(99_400);
  expect(safetyBudget(128_000, 3_000, 175_000)).toBe(safetyBudget(128_000, 3_000));
  expect(safetyBudget(undefined, 2_500, 175_000)).toBe(172_500);
  expect(safetyBudget(undefined, 500)).toBe(Infinity);
  expect(safetyBudget(undefined, 500, undefined)).toBe(Infinity);
});

test("B70: wake-only waits for the execution boundary after crossing the threshold", () => {
  const units = read(assistant("history", 104_000), user("wake", 2_500));
  const ready = chunk("ready", ["history"], 104_000);
  const state = withState({ buffered: [ready] });
  const decide = (run: typeof wake | undefined, atWakeOnly = true, budget = Infinity) =>
    decideProfileStep(units, state, OPEN, { ...profile, atWakeOnly }, run, budget);
  expect(decide(undefined)).toEqual([{ kind: "reflect", publish: false }]);
  expect(decide(wake)).toEqual([
    { kind: "activate", chunks: [ready], trigger: "threshold" },
    { kind: "reflect", publish: true },
  ]);
  expect(decide(undefined, false)[0]).toMatchObject({ kind: "activate", trigger: "threshold" });
  expect(decide(undefined, true, safetyBudget(128_000, 0))[0]).toMatchObject({ kind: "block" });
  expect(
    decideProfileStep(
      units,
      state,
      { ...OPEN, blockBackedOff: true },
      profile,
      undefined,
      100_000,
    )[0],
  ).toMatchObject({ kind: "activate", trigger: "block", chunks: [ready] });
});

test("B2/B4/B70: deferral keeps buffering even with a large covered backlog, and bounds blocking backlog batches", () => {
  const buffered = chunk("buffered", ["history"], 87_000);
  const state = withState({ buffered: [buffered] });
  const history = assistant("history", 87_000);
  const units = read(history, assistant("a", 7_000), assistant("b", 7_000), user("tip", 4_000));
  expect(decideProfileStep(units, state, OPEN, profile, undefined, Infinity)[0]).toMatchObject({
    kind: "buffer",
    units: [{ id: "a" }, { id: "b" }, { id: "tip" }],
    bounded: true,
  });
  const backlog = read(history, ...Array.from({ length: 12 }, (_, i) => assistant(`a${i}`, 6_000)));
  expect(decideProfileStep(backlog, state, OPEN, profile, undefined, Infinity)[0]).toMatchObject({
    kind: "block",
  });
  const block = planProfileBlocking(backlog, state, true, Infinity);
  expect(block.activate).toEqual([]);
  expect(block.publish).toBe(false);
  expect(block.batches).toHaveLength(6);
  expect(
    block.batches.every(
      (batch) => batch.reduce((sum, unit) => sum + unit.tokens, 0) <= OBSERVER_BATCH_TOKENS,
    ),
  ).toBe(true);
  expect(planProfileBlocking(backlog, state, true, 110_000)).toMatchObject({
    activate: [buffered],
    publish: false,
  });
});

test.each(["pinned request", "passthrough system message"])(
  "B70: the safety cutoff counts a large %s still visible to the model",
  async (kind) => {
    const f = fixture({
      activation: parseActivationConfig({ activationByAgent: { build: profile } }),
      host: { activationModel: async () => ({ window: 128_000, ttl: 300_000 }) },
    });
    if (kind === "pinned request") {
      const pinned = f.user(bulk(60_000));
      const first = f.assistant();
      await f.buffer("first", [pinned], 60_000);
      await f.store.commit({
        sessionId: SID,
        at: f.now,
        anchor: first,
        change: {
          kind: "activate",
          chunkIds: ["first"],
          trigger: "threshold",
          visibleUnits: [user(pinned, 60_000)],
        },
      });
    } else {
      f.raw.push({ role: "system", content: [{ type: "text", text: bulk(60_000) }] });
    }
    const ready = f.assistant(bulk(70_000));
    await f.buffer("ready", [ready], 70_000);
    const result = await f.send();
    expect(result.messages.some(({ id }) => id === ready)).toBe(false);
    expect(result.messages).toContain(f.raw[0]);
    expect(f.store.records(SID).at(-1)).toMatchObject({
      kind: "activation",
      trigger: "block",
      chunkIds: ["ready"],
    });
  },
);

test("B36/B70: actual agent switch and mid-execution injections do not manufacture a wake", async () => {
  let busy = 0;
  let idle = 0;
  const f = fixture({
    activation: parseActivationConfig({
      activationByAgent: { coordinator: { pendingTokens: 30_000, atWakeOnly: true } },
    }),
    host: { executionTime: async () => ({ busy, idle }) },
  });
  const asCoordinator = { agent: "coordinator" as SessionContext["agent"] };
  f.user("Start with the default agent");
  busy = f.now;
  await f.send();
  f.advance(10);
  const buffered = f.assistant(bulk(35_000));
  await f.buffer("large", [buffered], 35_000);
  const inRun = f.user("Delivered during the same execution", "injected");
  expect((await f.send(asCoordinator)).messages.some(({ id }) => id === buffered)).toBe(true);
  f.advance(20);
  f.assistant("Finish this run");
  idle = f.now;
  f.advance(10);
  busy = f.now;
  f.user("Background result after idle", "injected");
  const activated = await f.send(asCoordinator);
  expect(activated.messages.some(({ id }) => id === buffered)).toBe(false);
  const count = () => f.store.records(SID).filter(({ kind }) => kind === "activation").length;
  expect(count()).toBe(1);
  await f.send(asCoordinator);
  expect(count()).toBe(1);
  expect(activated.messages.some(({ id }) => id === inRun)).toBe(true);
  expect((await f.status(SID))?.threshold).toBe(30_000);
});

test("B25/B70: a held reflection waits for a wake without delaying observation", async () => {
  let busy = 0;
  let idle = 0;
  const f = fixture({
    activation: parseActivationConfig({ activationByAgent: { build: profile } }),
    host: { executionTime: async () => ({ busy, idle }) },
    reflector: {
      available: () => true,
      run: async () => ({ observations: "- Reflected", observationTokens: 500 }),
    },
  });
  busy = f.now;
  f.user();
  const old = f.assistant();
  await f.buffer("old", [old], 100, THRESHOLDS.reflectionTokens);
  await f.store.commit({
    sessionId: SID,
    at: f.now,
    anchor: old,
    change: { kind: "activate", chunkIds: ["old"], trigger: "threshold", visibleUnits: [] },
  });
  await f.send();
  await flushWork();
  expect(f.store.records(SID).some(({ kind }) => kind === "reflection")).toBe(false);
  f.user("Another item in the same busy period", "injected");
  await f.send();
  expect(f.store.records(SID).some(({ kind }) => kind === "reflection")).toBe(false);
  f.advance(20);
  idle = f.now;
  f.advance(10);
  busy = f.now;
  f.user("Wake", "injected");
  await f.send({ model: MODEL });
  expect((await f.status(SID))?.threshold).toBe(100_000);
  expect(f.store.records(SID).some(({ kind }) => kind === "reflection")).toBe(true);
});

test("B72: a mid-turn wake-only request publishes only after the ceiling is crossed", async () => {
  const activation = (midTurnTokens?: number) =>
    parseActivationConfig({
      activationByAgent: {
        build: {
          pendingTokens: 30_000,
          atWakeOnly: true,
          ...(midTurnTokens !== undefined && { midTurnTokens }),
        },
      },
    });
  const f = fixture({
    activation: activation(80_000),
    host: { activationModel: async () => ({ window: 1_000_000, ttl: 300_000 }) },
  });
  const first = f.assistant(bulk(60_000));
  await f.buffer("ready", [first], 60_000);
  const before = f.raw.slice();
  const below = await f.send();
  expect(below.messages).toEqual(before);
  expect(f.store.records(SID).filter(({ kind }) => kind === "activation")).toEqual([]);

  f.assistant(bulk(40_000));
  const above = await f.send();
  expect(above.messages.some(({ id }) => id === first)).toBe(false);
  expect(JSON.stringify(above.messages)).toContain("Memory ready");
  expect(f.store.records(SID).filter(({ kind }) => kind === "activation")).toMatchObject([
    { trigger: "block", chunkIds: ["ready"] },
  ]);

  const noCeiling = fixture({
    activation: activation(),
    host: { activationModel: async () => ({ window: 1_000_000, ttl: 300_000 }) },
  });
  const old = noCeiling.assistant(bulk(60_000));
  noCeiling.assistant(bulk(40_000));
  await noCeiling.buffer("ready", [old], 60_000);
  const raw = noCeiling.raw.slice();
  const unlimited = await noCeiling.send();
  expect(unlimited.messages).toEqual(raw);
  expect(noCeiling.store.records(SID).filter(({ kind }) => kind === "activation")).toEqual([]);
});

test("B72: after the ceiling fires and input drops below budget, further requests wait until it crosses again", async () => {
  const run = vi.fn(async () => ({
    observations: "- Observed later backlog",
    observationTokens: 100,
  }));
  const f = fixture({
    activation: parseActivationConfig({
      activationByAgent: {
        build: { pendingTokens: 30_000, atWakeOnly: true, midTurnTokens: 80_000 },
      },
    }),
    host: { activationModel: async () => ({ window: 1_000_000, ttl: 300_000 }) },
    observer: { available: () => true, run },
  });
  const first = f.assistant(bulk(80_000));
  f.assistant(bulk(1_000));
  await f.buffer("ready", [first], 80_000);
  const activations = () => f.store.records(SID).filter(({ kind }) => kind === "activation").length;
  const fired = await f.send();
  expect(fired.messages.some(({ id }) => id === first)).toBe(false);
  expect(activations()).toBe(1);
  expect(run).not.toHaveBeenCalled();

  await f.send();
  expect(activations()).toBe(1);
  f.assistant(bulk(1_000));
  await f.send();
  expect(activations()).toBe(1);
  expect(run).not.toHaveBeenCalled();

  f.assistant(bulk(80_000));
  await f.send();
  expect(run).toHaveBeenCalled();
  expect(activations()).toBeGreaterThan(1);
});

test("B72: a ceiling triggers observation and publication of read unbuffered backlog", async () => {
  const observed = { observations: "- Observed backlog", observationTokens: 100 };
  const ceilingRun = vi.fn(async () => observed);
  const ceiling = fixture({
    activation: parseActivationConfig({
      activationByAgent: {
        build: { pendingTokens: 30_000, atWakeOnly: true, midTurnTokens: 80_000 },
      },
    }),
    host: { activationModel: async () => ({ window: 1_000_000, ttl: 300_000 }) },
    observer: { available: () => true, run: ceilingRun },
  });
  ceiling.assistant(bulk(100_000));
  const result = await ceiling.send();
  expect(ceilingRun).toHaveBeenCalled();
  expect(ceiling.store.records(SID).filter(({ kind }) => kind === "activation")).toMatchObject([
    { trigger: "block" },
  ]);
  expect(JSON.stringify(result.messages)).toContain("Observed backlog");

  const plainRun = vi.fn(async () => observed);
  const plain = fixture({
    activation: parseActivationConfig({
      activationByAgent: { build: { pendingTokens: 30_000, atWakeOnly: true } },
    }),
    host: { activationModel: async () => ({ window: 1_000_000, ttl: 300_000 }) },
    observer: { available: () => true, run: plainRun },
  });
  plain.assistant(bulk(100_000));
  await plain.send();
  expect(plain.store.records(SID).filter(({ kind }) => kind === "activation")).toEqual([]);
  await flushWork();
  expect(plain.store.records(SID).filter(({ kind }) => kind === "activation")).toEqual([]);
});

test("B72: large system prompt and tool definitions count toward crossing the ceiling", async () => {
  const f = fixture({
    activation: parseActivationConfig({
      activationByAgent: {
        build: { pendingTokens: 30_000, atWakeOnly: true, midTurnTokens: 80_000 },
      },
    }),
    host: { activationModel: async () => ({ window: 1_000_000, ttl: 300_000 }) },
  });
  const ready = f.assistant(bulk(60_000));
  await f.buffer("ready", [ready], 60_000);
  const small = await f.send();
  expect(small.messages.some(({ id }) => id === ready)).toBe(true);
  expect(f.store.records(SID).filter(({ kind }) => kind === "activation")).toEqual([]);

  const large = await f.send({
    system: [text(bulk(15_000))],
    tools: { run: { description: bulk(15_000), input: { type: "object" } } },
  });
  expect(large.messages.some(({ id }) => id === ready)).toBe(false);
  expect(f.store.records(SID).filter(({ kind }) => kind === "activation")).toMatchObject([
    { trigger: "block", chunkIds: ["ready"] },
  ]);
});

// Characterization of current behavior, not a requirement: with no cooldown, each new
// read unit can trigger another mid-turn observation and publication.
test("B72: low headroom repeats mid-turn observation and publication for one new unit", async () => {
  const run = vi.fn(async (_input: ObserveInput) => ({
    observations: "- Observed the small unit",
    observationTokens: 100,
  }));
  const f = fixture({
    activation: parseActivationConfig({
      activationByAgent: {
        build: { pendingTokens: 30_000, atWakeOnly: true, midTurnTokens: 30_000 },
      },
    }),
    host: { activationModel: async () => ({ window: 1_000_000, ttl: 300_000 }) },
    observer: { available: () => true, run },
  });
  const old = f.user("Old request");
  const answer = f.assistant("Old answer");
  const anchor = f.user("Anchor request");
  await f.buffer("memory", [old, answer, anchor], 100, 25_000);
  await f.store.commit({
    sessionId: SID,
    anchor,
    at: f.now,
    change: { kind: "activate", chunkIds: ["memory"], trigger: "threshold", visibleUnits: [] },
  });
  f.assistant("Small new unit");
  const result = await f.send({ system: [text(bulk(10_000))] });
  expect(run).toHaveBeenCalledTimes(1);
  const transcripts = run.mock.calls.map(([input]) => input.transcript).join("\n");
  expect(transcripts).toContain("Small new unit");
  expect(transcripts).not.toContain("Old request");
  expect(f.store.records(SID).filter(({ kind }) => kind === "activation")).toHaveLength(2);
  expect(JSON.stringify(result.messages)).toContain("Observed the small unit");
});

test("B7/B70: serialized observer inputs stay bounded when one oversized unit reaches the backlog backstop", async () => {
  const requests: ObserveInput[] = [];
  const f = fixture({
    activation: parseActivationConfig({ activationByAgent: { build: profile } }),
    observer: {
      available: () => true,
      run: async (request) => {
        requests.push(request);
        return { observations: "- Observed the oversized unit", observationTokens: 30 };
      },
    },
  });
  f.user(bulk(71_000));
  f.assistant();
  const result = await f.send();
  expect(requests).toHaveLength(2);
  for (const { transcript } of requests)
    expect(estimateTokenCount(transcript)).toBeLessThanOrEqual(OBSERVER_BATCH_TOKENS);
  expect(result.messages[0]?.id).toBe(f.raw[0]?.id);
  expect((await f.store.read(SID)).engine.buffered).toHaveLength(2);
});

test("B12/B70: one background slot drains separate bounded batches without another request", async () => {
  const calls: ObserveInput[] = [];
  const completed = Promise.withResolvers<void>();
  const f = fixture({
    activation: parseActivationConfig({ activationByAgent: { build: profile } }),
    observer: {
      available: () => true,
      run: async (request) => {
        calls.push(request);
        if (calls.length === 2) completed.resolve();
        return { observations: "- Buffered history", observationTokens: 30 };
      },
    },
  });
  f.user();
  f.tool(34_000);
  const res = await f.send();
  expect(res.messages).toEqual(f.raw);
  await completed.promise;
  await flushWork();
  expect(calls.map(({ mode }) => mode)).toEqual(["buffer", "buffer"]);
  expect((await f.store.read(SID)).engine.buffered).toHaveLength(2);
  expect(f.store.records(SID).map(({ kind }) => kind)).toEqual(["chunk", "chunk"]);
});
