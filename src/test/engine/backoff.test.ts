import { describe, expect, it } from "vitest";
import { type Backoff, isBackedOff, recordFailure, recordSuccess } from "../../engine/index.ts";

describe("B44: failures back off per kind", () => {
  it("waits 60 s after the first failure, doubling to a 15-minute cap", () => {
    let backoff: Backoff = {};
    const delays: number[] = [];
    for (let failure = 0; failure < 7; failure += 1) {
      backoff = recordFailure(backoff, "block", 0);
      delays.push(backoff.block?.ms ?? 0);
    }
    expect(delays.map((ms) => ms / 1_000)).toEqual([60, 120, 240, 480, 900, 900, 900]);
  });

  it("blocks new attempts until the delay has passed", () => {
    const backoff = recordFailure({}, "buffer", 1_000);
    expect(isBackedOff(backoff, "buffer", 1_000)).toBe(true);
    expect(isBackedOff(backoff, "buffer", 60_999)).toBe(true);
    expect(isBackedOff(backoff, "buffer", 61_000)).toBe(false);
  });

  it("keeps each kind independent, and a success resets only its own kind", () => {
    let backoff = recordFailure({}, "buffer", 0);
    backoff = recordFailure(backoff, "reflect", 0);
    expect(isBackedOff(backoff, "block", 0)).toBe(false);
    backoff = recordSuccess(backoff, "buffer");
    expect(isBackedOff(backoff, "buffer", 0)).toBe(false);
    expect(isBackedOff(backoff, "reflect", 0)).toBe(true);
    // the next buffer failure starts over at 60 s
    expect(recordFailure(backoff, "buffer", 0).buffer?.ms).toBe(60_000);
  });
});
