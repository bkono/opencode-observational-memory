import { describe, expect, it } from "vitest";
import {
  BLOCKING_CONCURRENCY,
  BUFFER_WAIT_MS,
  computeStatus,
  EMPTY_STATE,
  THRESHOLDS,
} from "../../engine/index.ts";
import {
  calculateProjectedMessageRemoval,
  resolveBlockAfter,
  resolveBufferTokens,
  resolveRetentionFloor,
} from "../../upstream/thresholds.ts";
import { assistant, read, user } from "../engine-fixtures.ts";

describe("thresholds (Mastra Code's numbers, factor 1 per D13)", () => {
  it("B1: activation threshold is 30,000 pending message tokens", () => {
    expect(THRESHOLDS.messageTokens).toBe(30_000);
    const status = (tokens: number) => computeStatus(read(user("u", tokens)), EMPTY_STATE);
    expect(status(29_999).shouldObserve).toBe(false);
    expect(status(30_000).shouldObserve).toBe(true);
    expect(status(30_000).inBand).toBe(true);
  });

  it("B2: buffer interval is 6,000 (one fifth of B1)", () => {
    expect(THRESHOLDS.bufferTokens).toBe(6_000);
    expect(THRESHOLDS.bufferTokens).toBe(THRESHOLDS.messageTokens / 5);
  });

  it("B3: activation aims to keep a 2,000-token raw tail", () => {
    expect(THRESHOLDS.retentionFloor).toBe(2_000);
  });

  it("B4: observation blocks only from 60,000 (2 × B1)", () => {
    expect(THRESHOLDS.observationBlockAfter).toBe(60_000);
    const status = (tokens: number) =>
      computeStatus(read(user("u", 10), assistant("a", tokens)), EMPTY_STATE);
    expect(status(59_989).mustBlock).toBe(false);
    expect(status(59_989).inBand).toBe(true);
    expect(status(59_990).mustBlock).toBe(true);
    expect(status(59_990).inBand).toBe(false);
  });

  it("B5: reflection buffers from 20,000, activates at 40,000 and blocks at 44,000", () => {
    expect(THRESHOLDS.reflectionBufferAt).toBe(20_000);
    expect(THRESHOLDS.reflectionTokens).toBe(40_000);
    expect(THRESHOLDS.reflectionBlockAfter).toBe(44_000);
  });

  it("B17: the blocking path waits 60 s for in-flight buffering and runs 4 batches at a time", () => {
    expect(BUFFER_WAIT_MS).toBe(60_000);
    expect(BLOCKING_CONCURRENCY).toBe(4);
  });
});

describe("vendored Mastra threshold math (@mastra/memory 1.41.3)", () => {
  it("resolves ratios and multipliers the way Mastra documents them", () => {
    expect(resolveBufferTokens(0.25, 20_000)).toBe(5_000);
    expect(resolveBufferTokens(false, 20_000)).toBeUndefined();
    expect(resolveBlockAfter(1.5, 20_000)).toBe(30_000);
    expect(resolveBlockAfter(150_000, 20_000)).toBe(150_000);
    expect(resolveRetentionFloor(2_000, 30_000)).toBe(2_000);
    expect(resolveRetentionFloor(0.8, 30_000)).toBeCloseTo(6_000);
  });

  it("projects removal at the closest chunk boundary, biased over, with safeguards", () => {
    const chunks = (...tokens: number[]) => tokens.map((messageTokens) => ({ messageTokens }));
    expect(calculateProjectedMessageRemoval(chunks(6_000, 6_000), 2_000, 30_000, 1_500)).toBe(0);
    expect(
      calculateProjectedMessageRemoval(chunks(6_000, 6_000, 6_000), 2_000, 30_000, 14_000),
    ).toBe(12_000);
    // over would leave 500 < 1,000 raw tokens, so the under boundary wins
    expect(calculateProjectedMessageRemoval(chunks(10_000, 20_000), 2_000, 30_000, 30_500)).toBe(
      10_000,
    );
  });
});
