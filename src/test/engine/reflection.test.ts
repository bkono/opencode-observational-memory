import { describe, expect, it } from "vitest";
import { decideReflection } from "../../engine/index.ts";

const decide = (
  observationTokens: number,
  hasBufferedReflection = false,
  reflectionInFlight = false,
) => decideReflection({ observationTokens, hasBufferedReflection, reflectionInFlight });

describe("B25: the reflection decision table", () => {
  it("starts buffering in the background from 20k", () => {
    expect(decide(19_999)).toBe("none");
    expect(decide(20_000)).toBe("start-buffer");
    expect(decide(25_000, false, true)).toBe("none");
  });

  it("holds a buffered reflection until 40k", () => {
    expect(decide(39_999, true)).toBe("none");
    expect(decide(40_000, true)).toBe("activate-buffer");
  });

  it("between 40k and 44k with nothing buffered: buffer, never block", () => {
    expect(decide(40_000)).toBe("start-buffer");
    expect(decide(43_999)).toBe("start-buffer");
    expect(decide(41_000, false, true)).toBe("none");
  });

  it("blocks at 44k only when nothing is buffered", () => {
    expect(decide(44_000)).toBe("sync");
    expect(decide(44_000, false, true)).toBe("sync");
    expect(decide(44_000, true)).toBe("activate-buffer");
  });
});
