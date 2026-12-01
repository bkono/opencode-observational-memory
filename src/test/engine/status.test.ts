import { describe, expect, it } from "vitest";
import {
  activatableChunks,
  applyBuffer,
  applyDiscard,
  computeStatus,
  decideStep,
  type EngineState,
  selectActivationCount,
  staleChunkIds,
  type Unit,
} from "../../engine/index.ts";
import { assistant, chunk, OPEN, read, user, withState } from "../engine-fixtures.ts";

const ids = (items: readonly { id: string }[]) => items.map((item) => item.id);
const stale = (state: EngineState, units: readonly Unit[]) =>
  staleChunkIds(state, new Map(units.map((unit) => [unit.id, unit])));

describe("B10: pending and unbuffered accounting", () => {
  it("pending sums observable units not yet observed; unbuffered leaves out live buffered ones", () => {
    const units = read(
      user("u1", 1_000),
      assistant("a1", 2_000),
      user("shell", 4_000, { observable: false }),
      user("u2", 8_000),
      assistant("a2", 16_000),
    );
    const state = withState({ observed: ["u1"], buffered: [chunk("c1", ["a1", "u2"], 10_000)] });
    const status = computeStatus(units, state);
    expect(status.pendingTokens).toBe(24 + 2_000 + 8_000 + 16_000);
    expect(status.unbufferedTokens).toBe(24 + 16_000);
    expect(ids(status.unbuffered)).toEqual(["a2"]);
  });

  it("units of a stale chunk count as unbuffered again", () => {
    const units = read(user("u1", 1_000), assistant("a1", 2_000));
    const state = withState({ buffered: [chunk("c1", ["u1", "gone"], 1_500)] });
    const status = computeStatus(units, applyDiscard(state, stale(state, units)));
    expect(status.pendingTokens).toBe(3_024);
    expect(status.unbufferedTokens).toBe(3_024);
  });
});

describe("B11: chunk liveness", () => {
  it("a chunk is live only while every unit it covers is present and observable", () => {
    const units = read(
      user("u1"),
      assistant("a1"),
      user("u2", 10, { observable: false }),
      assistant("a2"),
    );
    const state = withState({
      buffered: [
        chunk("live", ["u1", "a1"], 20),
        chunk("lost-unit", ["reverted"], 20),
        chunk("unobservable", ["u2", "a2"], 20),
      ],
    });
    expect(stale(state, units)).toEqual(["lost-unit", "unobservable"]);
  });

  it("a revised unit makes the whole chunk stale and eligible for rebuffering", () => {
    const units = read(user("u1"), { ...assistant("a1", 7_000), revision: "revised" });
    const old = chunk("old", ["u1", "a1"], 7_010);
    const state = withState({ buffered: [old] });

    expect(stale(state, units)).toEqual(["old"]);
    const next = applyDiscard(state, ["old"]);
    expect(computeStatus(units, next).unbuffered).toEqual(units);
    expect(decideStep(units, next, OPEN)).toContainEqual({ kind: "buffer", units });
  });

  it("buffering rejects units already observed or covered by another buffered chunk", () => {
    const state = withState({
      observed: ["observed"],
      buffered: [chunk("pending", ["pending"], 7_000)],
    });
    expect(() => applyBuffer(state, chunk("duplicate", ["pending"], 7_000))).toThrow();
    expect(() => applyBuffer(state, chunk("duplicate", ["observed"], 10))).toThrow();
  });

  it("a stale chunk is skipped, not a stop: later live chunks still activate", () => {
    const units = read(user("u1"), assistant("a1"), assistant("a2"), assistant("a3"));
    const state = withState({
      buffered: [
        chunk("c1", ["u1"], 10),
        chunk("stale", ["gone"], 10),
        chunk("c3", ["a1", "a2"], 20),
      ],
    });
    expect(ids(activatableChunks(applyDiscard(state, stale(state, units)), units))).toEqual([
      "c1",
      "c3",
    ]);
  });
});

describe("B14/B15: unread units are never activated", () => {
  it("activation stops at the first chunk covering an unread unit", () => {
    // a2's tool results have not been seen by the model: no assistant unit follows them.
    const units = read(
      user("u1"),
      assistant("a1", 10, { tool: true }),
      assistant("a2", 10, { tool: true }),
    );
    expect(units.map((unit) => unit.read)).toEqual([true, true, false]);
    const state = withState({
      buffered: [chunk("c1", ["u1", "a1"], 20), chunk("c2", ["a2"], 10)],
    });
    expect(ids(activatableChunks(state, units))).toEqual(["c1"]);
    expect(computeStatus(units, state).canActivate).toBe(true);
    const onlyUnread = withState({ buffered: [chunk("c2", ["a2"], 10)] });
    expect(computeStatus(units, onlyUnread).canActivate).toBe(false);
  });
});

describe("B3/B15: activation count follows Mastra's projected removal toward pending − 2,000", () => {
  const chunks = (...tokens: number[]) =>
    tokens.map((t, i) => chunk(`c${i + 1}`, [`u${i + 1}`], t));

  it("activates down to the retention floor at a chunk boundary", () => {
    // pending 31k, target 29k: every boundary is under, so the highest one (all three).
    expect(selectActivationCount(chunks(6_000, 6_000, 6_000), 31_000)).toBe(3);
    // pending 14k, target 12k: exactly two chunks.
    expect(selectActivationCount(chunks(6_000, 6_000, 6_000), 14_000)).toBe(2);
    // within the floor already: nothing.
    expect(selectActivationCount(chunks(6_000, 6_000, 6_000), 1_500)).toBe(0);
    expect(selectActivationCount([], 50_000)).toBe(0);
  });

  it("prefers removing slightly more than the target", () => {
    // pending 27k, target 25k: 1k is under, 26k is over by 1k and leaves 1k raw.
    expect(selectActivationCount(chunks(1_000, 25_000), 27_000)).toBe(2);
  });

  it("falls back under when going over would leave fewer than 1,000 raw tokens", () => {
    // pending 30.5k, target 28.5k: over (30k) leaves 500, so under (10k).
    expect(selectActivationCount(chunks(10_000, 20_000), 30_500)).toBe(1);
  });

  it("falls back under when going over overshoots by more than 95% of the floor", () => {
    // Chunk counts from observation time can exceed today's pending count.
    // pending 12k, target 10k: over (14k) overshoots by 4k > 1.9k, so under (5k).
    expect(selectActivationCount(chunks(5_000, 9_000), 12_000)).toBe(1);
  });

  it("still activates the first chunk when every boundary fails the safeguards", () => {
    // pending 20.5k, target 18.5k: the only boundary (20k) overshoots by 1.5k but leaves 500.
    expect(selectActivationCount(chunks(20_000), 20_500)).toBe(1);
  });
});
