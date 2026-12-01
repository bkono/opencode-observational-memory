import { describe, expect, it } from "vitest";
import {
  formatFooter,
  formatReport,
  type OmStatus,
  parseOmArgs,
  STATUS_VERSION,
  statusSchema,
} from "../status.ts";

const facts: Omit<OmStatus, "line"> = {
  v: STATUS_VERSION,
  sessionID: "ses_root",
  at: 0,
  pendingTokens: 1_240,
  unbufferedTokens: 900,
  bufferedChunks: 2,
  threshold: 30_000,
  blockAfter: 60_000,
  memoryTokens: 825,
  reflectionTokens: 40_000,
  work: {},
  backoff: {},
  models: { chain: ["provider/first", "provider/second"], available: ["provider/second"] },
  recent: [],
};

const failure = { stage: "reflect", code: "REFLECTOR_CALL_FAILED", at: 1, attempts: [] } as const;
const fallback = {
  kind: "buffer",
  servedBy: "provider/second",
  at: 0,
  attempts: [],
} as const;

describe("OM status", () => {
  it("B60: footer shows pending/30.0k and mem/40.0k", () => {
    expect(formatFooter(facts)).toBe("OM 1.2k/30.0k · mem 825/40.0k");
  });

  it("B60: pending is null before the first hook while stored memory is shown", () => {
    const beforeHook = { ...facts, pendingTokens: null, unbufferedTokens: null };
    expect(formatFooter(beforeHook)).toBe("OM –/30.0k · mem 825/40.0k");
  });

  it.each(["disabled", "no-model", "read-only"] as const)(
    "B60: %s pause replaces work segments, not the warning",
    (kind) => {
      const input: Omit<OmStatus, "line"> = {
        ...facts,
        paused: { kind, reason: "Unavailable" },
        work: {
          observing: "block",
          observingTokens: 6_000,
          reflecting: "buffer",
          compacting: true,
        },
        lastFailure: failure,
      };
      expect(formatFooter(input)).toBe(
        "OM 1.2k/30.0k · mem 825/40.0k · paused · Unavailable · ⚠ last OM call failed (/om)",
      );
    },
  );

  it.each([
    [{ observing: "wait", reflecting: "buffer" }, "⏳ waiting for buffered observation"],
    [{ observing: "block", observingTokens: 6_000, reflecting: "buffer" }, "⏳ observing 6.0k"],
    [{ observing: "buffer", reflecting: "block", compacting: true }, "⏳ reflecting"],
    [
      { observing: "buffer", reflecting: "buffer", compacting: true },
      "observing… · reflecting… · compacting…",
    ],
  ] satisfies [OmStatus["work"], string][])(
    "B60: %j selects blocking work before background segments",
    (work, suffix) => {
      expect(formatFooter({ ...facts, work })).toBe(`OM 1.2k/30.0k · mem 825/40.0k · ${suffix}`);
    },
  );

  it("B60: last failure outranks fallback; clearing it exposes fallback", () => {
    const afterFallback = { ...facts, lastFallback: fallback };
    expect(formatFooter({ ...afterFallback, lastFailure: failure })).toBe(
      "OM 1.2k/30.0k · mem 825/40.0k · ⚠ last OM call failed (/om)",
    );
    expect(formatFooter(afterFallback)).toBe(
      "OM 1.2k/30.0k · mem 825/40.0k · ⚠ OM call retried or fell back (/om)",
    );
  });

  it("B62: report lists models, thresholds, memory, failures, backoff and recent events", () => {
    const status = statusSchema.parse({
      ...facts,
      line: formatFooter(facts),
      paused: { kind: "read-only", reason: "Stored prefix is stale" },
      lastFailure: failure,
      lastFallback: fallback,
      backoff: { buffer: { until: 61_234, ms: 60_000 } },
      cacheTtlMs: 300_000,
      recent: [
        { kind: "ignored-event", at: 0 },
        ...Array.from({ length: 12 }, (_, i) => ({ kind: `event-${i + 1}`, at: i })),
      ],
    });
    const report = formatReport(status);
    for (const fact of [
      ...status.models.chain,
      "1.2k",
      "30.0k",
      "60.0k",
      "825",
      "40.0k",
      "Stored prefix is stale",
      failure.code,
      "60000ms",
      "5m",
      "event-12",
    ]) {
      expect(report).toContain(fact);
    }
    expect(report).not.toContain("ignored-event");
  });

  it.each([
    [undefined, "status"],
    ["", "status"],
    ["  observations  ", "observations"],
    ["observations extra", "status"],
    ["Observations", "status"],
  ])("B62: /om arguments %j select %s", (raw, mode) => {
    expect(parseOmArgs(raw)).toBe(mode);
  });
});
