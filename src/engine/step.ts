import { BLOCKING_BATCH_FACTOR, THRESHOLDS, type Thresholds } from "./config.ts";
import {
  activatableChunks,
  applyActivation,
  type Chunk,
  computeStatus,
  type EngineState,
  type Status,
  selectActivationCount,
} from "./status.ts";
import { selectSafePrefix, type Unit } from "./units.ts";

export type ActivationTrigger = "threshold" | "ttl" | "provider_change" | "block" | "compaction";

/**
 * One planned action, in the order the runtime performs it. `buffer` starts in the background
 * and is never awaited (B12). `block` is the blocking path: the runtime waits a bounded time
 * for in-flight buffering, then follows {@link planBlocking} on fresh state (B17). `reflect`
 * comes last: the runtime calls `decideReflection` on the state the earlier actions produced.
 */
export type StepAction =
  | { readonly kind: "buffer"; readonly units: readonly Unit[]; readonly bounded?: boolean }
  | {
      readonly kind: "activate";
      readonly chunks: readonly Chunk[];
      readonly trigger: ActivationTrigger;
    }
  | { readonly kind: "block"; readonly budget?: number }
  | { readonly kind: "reflect"; readonly publish?: boolean };

/** What the runtime knows that the units do not. */
export interface Gates {
  /** An observer model is available. Without one no new observer work starts (B45). */
  readonly canObserve: boolean;
  /** A buffering call is already in flight; only one runs at a time (B12). */
  readonly bufferInFlight: boolean;
  /** Per-kind backoff after failures (B44). */
  readonly bufferBackedOff: boolean;
  readonly blockBackedOff: boolean;
}

/**
 * B2: whether background buffering should start now. Buffering triggers every
 * `bufferTokens` of unbuffered tokens, halving the interval once pending reaches
 * `messageTokens − 1.1 × bufferTokens`. It never starts at the backstop, where blocking takes
 * over, and in the band with nothing ready it buffers whatever exists so activation has
 * something to swap in.
 */
export function shouldBuffer(status: Status, t: Thresholds = THRESHOLDS): boolean {
  if (status.mustBlock || status.unbuffered.length === 0) return false;
  const rampPoint = t.messageTokens - t.bufferTokens * 1.1;
  const interval = status.pendingTokens >= rampPoint ? t.bufferTokens / 2 : t.bufferTokens;
  if (status.unbufferedTokens >= interval) return true;
  return status.inBand && !status.canActivate;
}

/** B12: the units a new buffering call observes (the whole safe prefix), or none. */
export function planBuffer(
  status: Status,
  gates: Gates,
  t: Thresholds = THRESHOLDS,
): readonly Unit[] | undefined {
  if (!gates.canObserve || gates.bufferInFlight || gates.bufferBackedOff) return undefined;
  if (!shouldBuffer(status, t)) return undefined;
  const slice = selectSafePrefix(status.unbuffered);
  return slice.length > 0 ? slice : undefined;
}

function activation(
  state: EngineState,
  units: readonly Unit[],
  pendingTokens: number,
  trigger: ActivationTrigger,
  t: Thresholds,
): Chunk[] {
  const ready = activatableChunks(state, units);
  const count = trigger === "block" ? ready.length : selectActivationCount(ready, pendingTokens, t);
  return ready.slice(0, count);
}

/**
 * B16, one step inside a run (the head of each `context` call after the first): skip
 * buffering when band activation is possible, else maybe buffer; activate at the threshold;
 * block at the backstop unless backed off; then decide reflection.
 */
export function decideStep(
  units: readonly Unit[],
  state: EngineState,
  gates: Gates,
  t: Thresholds = THRESHOLDS,
): StepAction[] {
  const actions: StepAction[] = [];
  let status = computeStatus(units, state, t);

  if (!(status.inBand && status.canActivate)) {
    const slice = planBuffer(status, gates, t);
    if (slice) actions.push({ kind: "buffer", units: slice });
  }

  if (status.shouldObserve && status.canActivate) {
    const chunks = activation(state, units, status.pendingTokens, "threshold", t);
    if (chunks.length > 0) {
      actions.push({ kind: "activate", chunks, trigger: "threshold" });
      status = computeStatus(units, applyActivation(state, chunks, state.exemptUnitIds), t);
    }
  }

  if (status.mustBlock && !gates.blockBackedOff) actions.push({ kind: "block" });
  actions.push({ kind: "reflect" });
  return actions;
}

/** Facts about the run that is starting (B36). */
export interface RunStart {
  readonly now: number;
  /** Provider of the newest assistant message, if any. */
  readonly lastProvider?: string;
  /** Provider of the model this run uses. */
  readonly provider?: string;
  /** Newest activity: the latest assistant message or warming request OM shaped (B37). */
  readonly lastActivityAt?: number;
  /** The model's prompt-cache lifetime (B37). */
  readonly cacheTtlMs?: number;
}

/** B36: provider change, then idle past the cache TTL, then the threshold. */
export function runStartTrigger(
  run: RunStart,
  status: Status,
  t: Thresholds = THRESHOLDS,
): ActivationTrigger | undefined {
  if (
    t.activateOnProviderChange &&
    run.lastProvider &&
    run.provider &&
    run.lastProvider !== run.provider
  ) {
    return "provider_change";
  }
  if (
    run.lastActivityAt !== undefined &&
    run.lastActivityAt > 0 &&
    run.cacheTtlMs !== undefined &&
    run.now - run.lastActivityAt >= run.cacheTtlMs
  ) {
    return "ttl";
  }
  if (status.shouldObserve) return "threshold";
  return undefined;
}

/**
 * B36, the first `context` call of a run, part one: activate on the run-start trigger when a
 * chunk is ready, then reflect. Reflection can wait on the model and change the state and
 * gates, so the rest of run start is {@link continueRunStart}, decided afterwards on fresh
 * inputs.
 */
export function decideRunStart(
  units: readonly Unit[],
  state: EngineState,
  run: RunStart,
  t: Thresholds = THRESHOLDS,
): StepAction[] {
  const actions: StepAction[] = [];
  const status = computeStatus(units, state, t);
  const trigger = runStartTrigger(run, status, t);
  if (trigger && status.canActivate) {
    const chunks = activation(state, units, status.pendingTokens, trigger, t);
    if (chunks.length > 0) actions.push({ kind: "activate", chunks, trigger });
  }
  actions.push({ kind: "reflect" });
  return actions;
}

/**
 * B36, part two, after the run-start reflection settled: block at the backstop unless backed
 * off, or else maybe buffer.
 */
export function continueRunStart(
  units: readonly Unit[],
  state: EngineState,
  gates: Gates,
  t: Thresholds = THRESHOLDS,
): StepAction[] {
  const status = computeStatus(units, state, t);
  if (status.mustBlock && !gates.blockBackedOff) return [{ kind: "block" }];
  const slice = planBuffer(status, gates, t);
  return slice ? [{ kind: "buffer", units: slice }] : [];
}

/** The blocking path's plan on fresh state, after the bounded wait for in-flight buffering. */
export interface BlockingPlan {
  /** Every ready chunk, activated before any model call. */
  readonly activate: readonly Chunk[];
  /** Read, unbuffered units to observe synchronously, in batches. Empty when not needed. */
  readonly batches: readonly (readonly Unit[])[];
}

/**
 * B17: activate everything ready; if pending is still at the backstop, observe the remaining
 * read units in batches of about 2 × `bufferTokens` that end at safe boundaries. The runtime
 * runs the batches {@link BLOCKING_CONCURRENCY} at a time, then activates everything ready.
 */
export function planBlocking(
  units: readonly Unit[],
  state: EngineState,
  canObserve: boolean,
  t: Thresholds = THRESHOLDS,
): BlockingPlan {
  const status = computeStatus(units, state, t);
  const activate = activation(state, units, status.pendingTokens, "block", t);
  const after = computeStatus(units, applyActivation(state, activate, state.exemptUnitIds), t);
  if (!after.mustBlock || !canObserve) return { activate, batches: [] };
  const safe = selectSafePrefix(after.unbuffered.filter((unit) => unit.read));
  return { activate, batches: blockingBatches(safe, t) };
}

/** Splits units into batches that close at the first safe boundary past the batch limit. */
export function blockingBatches(units: readonly Unit[], t: Thresholds = THRESHOLDS): Unit[][] {
  const limit = t.bufferTokens * BLOCKING_BATCH_FACTOR;
  const batches: Unit[][] = [];
  let current: Unit[] = [];
  let tokens = 0;
  for (const unit of units) {
    current.push(unit);
    tokens += unit.tokens;
    if (tokens >= limit && selectSafePrefix(current).length === current.length) {
      batches.push(current);
      current = [];
      tokens = 0;
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
