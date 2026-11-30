import { describe, expect, it } from "vitest";
import {
  blockingBatches,
  computeStatus,
  continueRunStart,
  decideRunStart,
  decideStep,
  EMPTY_STATE,
  omittedUnitIds,
  planBlocking,
  planBuffer,
  type RunStart,
  runStartTrigger,
  shouldBuffer,
} from "../../engine/index.ts";
import { assistant, chunk, OPEN, read, Simulation, user, withState } from "../engine-fixtures.ts";

const ids = (items: readonly { id: string }[]) => items.map((item) => item.id);
const kinds = (actions: { kind: string }[]) => actions.map((action) => action.kind);

describe("B2: buffer cadence", () => {
  it("buffers every 6,000 unbuffered tokens", () => {
    const status = (tokens: number) => computeStatus(read(user("u", tokens)), EMPTY_STATE);
    expect(shouldBuffer(status(5_999))).toBe(false);
    expect(shouldBuffer(status(6_000))).toBe(true);
  });

  it("halves the interval to 3,000 once pending reaches 30,000 − 1.1 × 6,000 = 23,400", () => {
    const at = (bufferedTokens: number, unbufferedTokens: number) =>
      computeStatus(
        read(user("u1", bufferedTokens), assistant("a1", unbufferedTokens)),
        withState({ buffered: [chunk("c1", ["u1"], bufferedTokens)] }),
      );
    expect(shouldBuffer(at(20_399, 3_000))).toBe(false); // pending 23,399
    expect(shouldBuffer(at(20_400, 3_000))).toBe(true); // pending 23,400
    expect(shouldBuffer(at(20_401, 2_999))).toBe(false); // pending 23,400, under 3,000
  });

  it("in the band with nothing ready, buffers whatever exists", () => {
    // pending 31k: the 30.5k chunk covers unread tool results, and only 500 tokens are unbuffered.
    const status = computeStatus(
      read(user("u1", 500), assistant("a1", 30_500, { tool: true })),
      withState({ buffered: [chunk("c1", ["a1"], 30_500)] }),
    );
    expect(status.inBand).toBe(true);
    expect(status.canActivate).toBe(false);
    expect(status.unbufferedTokens).toBe(500);
    expect(shouldBuffer(status)).toBe(true);
  });

  it("never buffers at the backstop, where blocking takes over", () => {
    const status = computeStatus(read(user("u", 60_000)), EMPTY_STATE);
    expect(status.mustBlock).toBe(true);
    expect(shouldBuffer(status)).toBe(false);
  });
});

describe("B12: one background buffering call over the whole safe prefix", () => {
  const units = read(
    user("u1", 2_000),
    assistant("a1", 3_000, { tool: true }),
    assistant("a2", 2_000, { toolCallIds: ["pending"], toolResultIds: [] }),
  );
  const status = computeStatus(units, EMPTY_STATE);

  it("takes every unbuffered unit up to the first open call", () => {
    expect(ids(planBuffer(status, OPEN) ?? [])).toEqual(["u1", "a1"]);
  });

  it("starts nothing while a call is in flight, while backed off, or without a model", () => {
    expect(planBuffer(status, { ...OPEN, bufferInFlight: true })).toBeUndefined();
    expect(planBuffer(status, { ...OPEN, bufferBackedOff: true })).toBeUndefined();
    expect(planBuffer(status, { ...OPEN, canObserve: false })).toBeUndefined();
  });

  it("never awaits buffering: a step's actions are planned without its result", () => {
    // The plan with buffering in flight is the plan without the buffer action.
    const busy = decideStep(units, EMPTY_STATE, { ...OPEN, bufferInFlight: true });
    expect(kinds(busy)).toEqual(["reflect"]);
    expect(kinds(decideStep(units, EMPTY_STATE, OPEN))).toEqual(["buffer", "reflect"]);
  });
});

describe("B16: step order", () => {
  it("below the threshold: maybe buffer, then reflect", () => {
    const units = read(user("u1", 100), assistant("a1", 7_000, { tool: true }));
    expect(kinds(decideStep(units, EMPTY_STATE, OPEN))).toEqual(["buffer", "reflect"]);
  });

  it("in the band with a ready chunk: activate instead of buffering", () => {
    const units = read(
      user("u1", 100),
      assistant("a1", 24_000, { tool: true }),
      assistant("a2", 7_000, { tool: true }),
    );
    const state = withState({ buffered: [chunk("c1", ["u1", "a1"], 24_100)] });
    const status = computeStatus(units, state);
    expect(status.inBand && status.canActivate).toBe(true);
    expect(status.unbufferedTokens).toBeGreaterThanOrEqual(6_000);
    const actions = decideStep(units, state, OPEN);
    expect(kinds(actions)).toEqual(["activate", "reflect"]);
    expect(actions[0]).toMatchObject({ trigger: "threshold" });
  });

  it("at the backstop: activate what is ready, then block if still at the backstop", () => {
    const units = read(
      user("u1", 100),
      assistant("a1", 6_000, { tool: true }),
      assistant("a2", 70_000, { tool: true }),
      assistant("a3", 100),
    );
    const state = withState({ buffered: [chunk("c1", ["u1", "a1"], 6_100)] });
    expect(kinds(decideStep(units, state, OPEN))).toEqual(["activate", "block", "reflect"]);
  });

  it("does not block when the activation clears the backstop", () => {
    const units = read(
      user("u1", 100),
      assistant("a1", 58_000, { tool: true }),
      assistant("a2", 3_000),
    );
    const state = withState({ buffered: [chunk("c1", ["u1", "a1"], 58_100)] });
    expect(computeStatus(units, state).mustBlock).toBe(true);
    expect(kinds(decideStep(units, state, OPEN))).toEqual(["activate", "reflect"]);
  });

  it("does not block while the blocking path is backed off (regression 8)", () => {
    const units = read(
      user("u1", 100),
      assistant("a1", 70_000, { tool: true }),
      assistant("a2", 100),
    );
    expect(kinds(decideStep(units, EMPTY_STATE, OPEN))).toEqual(["block", "reflect"]);
    expect(kinds(decideStep(units, EMPTY_STATE, { ...OPEN, blockBackedOff: true }))).toEqual([
      "reflect",
    ]);
  });

  it("activation is a swap with no model call: it runs without an observer model (B15, B45)", () => {
    const units = read(
      user("u1", 100),
      assistant("a1", 24_000, { tool: true }),
      assistant("a2", 7_000, { tool: true }),
    );
    const state = withState({ buffered: [chunk("c1", ["u1", "a1"], 24_100)] });
    expect(kinds(decideStep(units, state, { ...OPEN, canObserve: false }))).toEqual([
      "activate",
      "reflect",
    ]);
  });
});

describe("B4/B17: the blocking path", () => {
  it("activates every ready chunk, not the projected count", () => {
    const units = read(
      user("u1", 100),
      assistant("a1", 39_900, { tool: true }),
      assistant("a2", 21_500, { tool: true }),
      assistant("a3", 500),
    );
    const state = withState({
      buffered: [chunk("c1", ["u1", "a1"], 40_000), chunk("c2", ["a2"], 21_500)],
    });
    // The threshold path would take one chunk (taking both leaves under 1,000 raw tokens).
    const step = decideStep(units, state, OPEN);
    expect(kinds(step)).toEqual(["activate", "reflect"]);
    expect(step[0]?.kind === "activate" && ids(step[0].chunks)).toEqual(["c1"]);
    const plan = planBlocking(units, state, true);
    expect(ids(plan.activate)).toEqual(["c1", "c2"]);
    expect(plan.batches).toEqual([]);
  });

  it("observes the remaining read, unbuffered units in ~12k batches at safe boundaries", () => {
    const steps = Array.from({ length: 10 }, (_, i) =>
      assistant(`a${i + 1}`, 6_000, { tool: true }),
    );
    // a10 is unread: no assistant unit follows its results.
    const units = read(user("u0", 100), ...steps);
    const plan = planBlocking(units, EMPTY_STATE, true);
    expect(plan.activate).toEqual([]);
    expect(plan.batches.map((batch) => ids(batch))).toEqual([
      ["u0", "a1", "a2"],
      ["a3", "a4"],
      ["a5", "a6"],
      ["a7", "a8"],
      ["a9"],
    ]);
  });

  it("plans no model work without an observer model", () => {
    const units = read(
      user("u1", 100),
      assistant("a1", 70_000, { tool: true }),
      assistant("a2", 100),
    );
    expect(planBlocking(units, EMPTY_STATE, false).batches).toEqual([]);
  });

  it("a batch only closes at a safe boundary", () => {
    const units = read(
      user("u1", 13_000),
      assistant("a1", 12_500, { toolCallIds: ["open"], toolResultIds: [] }),
      user("u2", 100),
      assistant("a2", 100),
    );
    // u1 alone reaches 12k. a1 reaches it too but is open until u2 orphans its call.
    expect(blockingBatches(units).map((batch) => ids(batch))).toEqual([
      ["u1"],
      ["a1", "u2"],
      ["a2"],
    ]);
  });
});

describe("B36: run start", () => {
  const units = read(
    user("u1", 100),
    assistant("a1", 6_000, { tool: true }),
    assistant("a2", 50),
    user("u2", 50),
  );
  const ready = withState({ buffered: [chunk("c1", ["u1", "a1"], 6_100)] });
  const warm: RunStart = {
    now: 10_000,
    lastActivityAt: 9_000,
    cacheTtlMs: 300_000,
    provider: "openai",
    lastProvider: "openai",
  };

  it("activates on a provider change", () => {
    const run = { ...warm, provider: "claude-agent" };
    expect(runStartTrigger(run, computeStatus(units, ready))).toBe("provider_change");
    const actions = decideRunStart(units, ready, run);
    expect(kinds(actions)).toEqual(["activate", "reflect"]);
    expect(actions[0]).toMatchObject({ trigger: "provider_change" });
  });

  it("orders the triggers provider change, then TTL, then threshold", () => {
    const big = read(
      user("u1", 100),
      assistant("a1", 30_000, { tool: true }),
      assistant("a2", 50),
      user("u2", 50),
    );
    const status = computeStatus(big, EMPTY_STATE);
    expect(status.shouldObserve).toBe(true);
    const idle = { ...warm, now: 9_000 + 300_000 };
    expect(runStartTrigger({ ...idle, provider: "claude-agent" }, status)).toBe("provider_change");
    expect(runStartTrigger(idle, status)).toBe("ttl");
    expect(runStartTrigger(warm, status)).toBe("threshold");
  });

  it("activates once idle reaches the cache TTL", () => {
    const run = { ...warm, now: 9_000 + 300_000 };
    expect(runStartTrigger(run, computeStatus(units, ready))).toBe("ttl");
    expect(
      runStartTrigger({ ...run, now: run.now - 1 }, computeStatus(units, ready)),
    ).toBeUndefined();
  });

  it("does not activate below the threshold while the cache is warm", () => {
    expect(kinds(decideRunStart(units, ready, warm))).toEqual(["reflect"]);
  });

  it("activates at the threshold", () => {
    const big = read(
      user("u1", 100),
      assistant("a1", 30_000, { tool: true }),
      assistant("a2", 50),
      user("u2", 50),
    );
    const state = withState({ buffered: [chunk("c1", ["u1", "a1"], 30_100)] });
    expect(decideRunStart(big, state, warm)[0]).toMatchObject({ trigger: "threshold" });
  });

  it("after reflection: blocks at the backstop, or else maybe buffers", () => {
    const huge = read(
      user("u1", 100),
      assistant("a1", 70_000, { tool: true }),
      assistant("a2", 50),
      user("u2", 50),
    );
    expect(kinds(decideRunStart(huge, EMPTY_STATE, warm))).toEqual(["reflect"]);
    expect(kinds(continueRunStart(huge, EMPTY_STATE, OPEN))).toEqual(["block"]);
    expect(kinds(continueRunStart(huge, EMPTY_STATE, { ...OPEN, blockBackedOff: true }))).toEqual(
      [],
    );
    expect(kinds(continueRunStart(units, EMPTY_STATE, OPEN))).toEqual(["buffer"]);
  });

  it("decides buffering on the gates as they are after reflection", () => {
    // Buffering was in flight when the run started and finished while reflection ran.
    expect(kinds(continueRunStart(units, EMPTY_STATE, { ...OPEN, bufferInFlight: true }))).toEqual(
      [],
    );
    expect(kinds(continueRunStart(units, EMPTY_STATE, OPEN))).toEqual(["buffer"]);
  });
});

describe("scenarios over tool steps (Pi runtime and regression specs)", () => {
  it("P3: buffers in the background and activates in the band, never blocking", () => {
    const sim = new Simulation(user("start", 10));
    for (let step = 0; step < 12; step += 1) sim.toolStep(6_000);
    expect(sim.log).toContain("buffer");
    expect(sim.log).toContain("activate");
    expect(sim.log).not.toContain("block");
    expect(computeStatus(sim.view(), sim.state).pendingTokens).toBeLessThan(30_000);
  });

  it("regression 2: an aborted tool call does not wedge buffering", () => {
    const sim = new Simulation(
      user("start", 10),
      assistant("dead", 10, { toolCallIds: ["dead"], toolResultIds: [], failed: true }),
      user("try again", 10),
    );
    for (let step = 0; step < 8; step += 1) sim.toolStep(6_000);
    expect(sim.log).toContain("activate");
    expect(computeStatus(sim.view(), sim.state).mustBlock).toBe(false);
  });

  it("regression 2b: an orphaned call does not wedge buffering", () => {
    const sim = new Simulation(
      user("start", 10),
      assistant("orphan", 10, { toolCallIds: ["orphan"], toolResultIds: [] }),
      user("never mind", 10),
    );
    for (let step = 0; step < 8; step += 1) sim.toolStep(6_000);
    expect(sim.log).toContain("activate");
  });

  it("regression 7: tool results the model never saw are not activated at the next run start", () => {
    const sim = new Simulation(user("start", 10));
    for (let step = 0; step < 3; step += 1) sim.toolStep(6_000);
    // The run ends right after its tools ran; idle buffering covers the unseen results.
    sim.units.push(assistant("last", 6_000, { tool: true }));
    sim.state = {
      ...sim.state,
      buffered: [...sim.state.buffered, chunk("unseen", ["last"], 6_000)],
    };
    sim.units.push(user("continue", 10));
    const units = sim.view();
    const actions = decideRunStart(units, sim.state, {
      now: 10 * 3_600_000,
      lastActivityAt: 1,
      cacheTtlMs: 300_000,
    });
    const activated = actions.flatMap((action) =>
      action.kind === "activate" ? ids(action.chunks) : [],
    );
    expect(activated.length).toBeGreaterThan(0);
    expect(activated).not.toContain("unseen");
  });

  it("R1: a buffered unit that leaves context does not strand the rest of its chunk", () => {
    const sim = new Simulation(user("start", 10));
    sim.toolStep(3_000);
    sim.units.push(assistant("failed", 3_000));
    sim.toolStep(6_000);
    const stale = sim.state.buffered.find((c) => c.unitIds.includes("failed"));
    expect(stale).toBeDefined();
    // The failed attempt is removed from the history before a retry.
    sim.units = sim.units.filter((unit) => unit.id !== "failed");
    for (let step = 0; step < 10; step += 1) sim.toolStep(6_000);
    const present = new Set(sim.units.map((unit) => unit.id));
    for (const id of stale?.unitIds ?? []) {
      if (present.has(id)) expect(sim.state.observedUnitIds.has(id)).toBe(true);
    }
    expect(computeStatus(sim.view(), sim.state).pendingTokens).toBeLessThan(30_000);
  });

  it("B33: the run's request stays raw through activation, until a newer request and activation", () => {
    const sim = new Simulation(user("start", 10));
    for (let step = 0; step < 6; step += 1) sim.toolStep(6_000);
    expect(sim.state.observedUnitIds.has("start")).toBe(true);
    expect(omittedUnitIds(sim.state).has("start")).toBe(false);
    sim.step(user("next task", 10));
    expect(omittedUnitIds(sim.state).has("start")).toBe(false);
    const before = sim.log.filter((kind) => kind === "activate").length;
    for (let step = 0; step < 6; step += 1) sim.toolStep(6_000);
    expect(sim.log.filter((kind) => kind === "activate").length).toBeGreaterThan(before);
    expect(omittedUnitIds(sim.state).has("start")).toBe(true);
  });
});
