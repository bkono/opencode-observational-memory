import {
  resolveBlockAfter,
  resolveBufferTokens,
  resolveRetentionFloor,
} from "../upstream/thresholds.ts";

/**
 * Mastra Code's observational-memory settings, as Pi OM v2 ships them (lock B1 to B5).
 * These numbers are the product; there is no config surface for them.
 */
export const MASTRA_CODE_OM = {
  observation: {
    messageTokens: 30_000,
    bufferTokens: 1 / 5,
    bufferActivation: 2_000,
    blockAfter: 2,
  },
  reflection: {
    observationTokens: 40_000,
    bufferActivation: 1 / 2,
    blockAfter: 1.1,
  },
  activateOnProviderChange: true,
} as const;

/**
 * Thresholds in OM's local token counts. Every model uses them with a factor of 1 (D13):
 * no calibration until a working system has real-world measurements.
 */
export interface Thresholds {
  /** B1: pending message tokens at which ready chunks activate. */
  readonly messageTokens: number;
  /** B2: background buffering interval, in unbuffered message tokens. */
  readonly bufferTokens: number;
  /** Mastra `bufferActivation`, passed as is to the projected-removal math. */
  readonly bufferActivation: number;
  /** B3: raw message tokens activation aims to keep. */
  readonly retentionFloor: number;
  /** B4: pending message tokens at which observation blocks. */
  readonly observationBlockAfter: number;
  /** B5: observation tokens at which a buffered reflection activates. */
  readonly reflectionTokens: number;
  /** B5: observation tokens at which background reflection starts. */
  readonly reflectionBufferAt: number;
  /** B5: observation tokens at which reflection blocks. */
  readonly reflectionBlockAfter: number;
  readonly activateOnProviderChange: boolean;
}

function resolveThresholds(): Thresholds {
  const o = MASTRA_CODE_OM.observation;
  const r = MASTRA_CODE_OM.reflection;
  const blockAfter = resolveBlockAfter(o.blockAfter, o.messageTokens);
  const bufferTokens = resolveBufferTokens(o.bufferTokens, o.messageTokens);
  const reflectionBlockAfter = resolveBlockAfter(r.blockAfter, r.observationTokens);
  if (
    bufferTokens === undefined ||
    blockAfter === undefined ||
    reflectionBlockAfter === undefined
  ) {
    throw new Error("OM thresholds did not resolve");
  }
  return {
    messageTokens: o.messageTokens,
    bufferTokens,
    bufferActivation: o.bufferActivation,
    retentionFloor: resolveRetentionFloor(o.bufferActivation, o.messageTokens),
    observationBlockAfter: blockAfter,
    reflectionTokens: r.observationTokens,
    reflectionBufferAt: r.observationTokens * r.bufferActivation,
    reflectionBlockAfter,
    activateOnProviderChange: MASTRA_CODE_OM.activateOnProviderChange,
  };
}

export const THRESHOLDS: Thresholds = Object.freeze(resolveThresholds());

/** B17: upper bound on waiting for in-flight buffering before a blocking observation. */
export const BUFFER_WAIT_MS = 60_000;
/** B17: a blocking observation batch closes at the first safe boundary past this many tokens. */
export const BLOCKING_BATCH_FACTOR = 2;
/** B17: blocking observation batches run this many at a time. */
export const BLOCKING_CONCURRENCY = 4;
