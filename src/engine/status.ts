import { calculateProjectedMessageRemoval } from "../upstream/thresholds.ts";
import { THRESHOLDS, type Thresholds } from "./config.ts";
import type { Unit } from "./units.ts";

/** One observer result covering a run of units. */
export interface Chunk {
  readonly id: string;
  /** Covered unit ids, in order (B9). */
  readonly unitIds: readonly string[];
  /** Message tokens of the covered units when observed. */
  readonly messageTokens: number;
  /** Tokens of the observations themselves. */
  readonly observationTokens: number;
}

/** The slice of OM state the decisions read. The store (phase 4) replays it from records. */
export interface EngineState {
  /** Units covered by any activated chunk, folded into a reflection or not. */
  readonly observedUnitIds: ReadonlySet<string>;
  /** Buffered chunks not yet activated, in creation order. */
  readonly buffered: readonly Chunk[];
  /** Size of active memory (reflection plus active chunks), in observation tokens. */
  readonly observationTokens: number;
  /**
   * The units pinned raw at the latest prefix change: the protected request (B33) and the newest
   * goal continuation (Decision 6).
   */
  readonly exemptUnitIds: ReadonlySet<string>;
}

export const EMPTY_STATE: EngineState = Object.freeze({
  observedUnitIds: new Set<string>(),
  buffered: [],
  observationTokens: 0,
  exemptUnitIds: new Set<string>(),
});

export interface Status {
  /** B10: tokens of observable units not yet observed, buffered or not. */
  readonly pendingTokens: number;
  /** B10: pending tokens not covered by a live buffered chunk. */
  readonly unbufferedTokens: number;
  readonly unobserved: readonly Unit[];
  readonly unbuffered: readonly Unit[];
  /** B1: pending reached the activation threshold. */
  readonly shouldObserve: boolean;
  /** Threshold reached, backstop not: activate if a chunk is ready, never block. */
  readonly inBand: boolean;
  /** B4: the only state that may block. */
  readonly mustBlock: boolean;
  readonly canActivate: boolean;
  readonly observationTokens: number;
}

function sum(units: readonly Unit[]): number {
  return units.reduce((total, unit) => total + unit.tokens, 0);
}

export function computeStatus(
  units: readonly Unit[],
  state: EngineState,
  t: Thresholds = THRESHOLDS,
): Status {
  const unobserved = units.filter((unit) => unit.observable && !state.observedUnitIds.has(unit.id));
  const covered = new Set(liveBufferedChunks(state, units).flatMap((chunk) => chunk.unitIds));
  const unbuffered = unobserved.filter((unit) => !covered.has(unit.id));
  const pendingTokens = sum(unobserved);
  return {
    pendingTokens,
    unbufferedTokens: sum(unbuffered),
    unobserved,
    unbuffered,
    shouldObserve: pendingTokens >= t.messageTokens,
    inBand: pendingTokens >= t.messageTokens && pendingTokens < t.observationBlockAfter,
    mustBlock: pendingTokens >= t.observationBlockAfter,
    canActivate: activatableChunks(state, units).length > 0,
    observationTokens: state.observationTokens,
  };
}

/**
 * B11: a buffered chunk is live only while every unit it covers is present and observable.
 * A chunk that lost a unit (a revert, an edit, a cut through it) is stale; its remaining units
 * count as unbuffered again and get buffered again, so nothing is stranded.
 */
export function liveBufferedChunks(state: EngineState, units: readonly Unit[]): Chunk[] {
  const present = new Set(units.filter((unit) => unit.observable).map((unit) => unit.id));
  return state.buffered.filter((chunk) => chunk.unitIds.every((id) => present.has(id)));
}

/** B14/B15: live buffered chunks, in order, up to the first one that covers an unread unit. */
export function activatableChunks(state: EngineState, units: readonly Unit[]): Chunk[] {
  const unread = new Set(units.filter((unit) => !unit.read).map((unit) => unit.id));
  const ready: Chunk[] = [];
  for (const chunk of liveBufferedChunks(state, units)) {
    if (chunk.unitIds.some((id) => unread.has(id))) break;
    ready.push(chunk);
  }
  return ready;
}

/**
 * B3/B15: how many leading ready chunks to activate. Mastra's projected-removal math picks
 * the chunk boundary that brings pending down to the retention floor, biased toward removing
 * slightly more, with its overshoot safeguards. This maps the removed tokens to a count.
 */
export function selectActivationCount(
  chunks: readonly Chunk[],
  pendingTokens: number,
  t: Thresholds = THRESHOLDS,
): number {
  if (chunks.length === 0 || pendingTokens <= t.retentionFloor) return 0;
  const removal = calculateProjectedMessageRemoval(
    chunks.map((chunk) => ({ messageTokens: chunk.messageTokens })),
    t.bufferActivation,
    t.messageTokens,
    pendingTokens,
  );
  let cumulative = 0;
  for (let index = 0; index < chunks.length; index += 1) {
    cumulative += chunks[index]?.messageTokens ?? 0;
    if (cumulative >= removal) return index + 1;
  }
  return chunks.length;
}

/**
 * B33: a change the model sees anyway (an activation, a reflection, a compaction) moves the
 * cached prefix, so the omission set is refreshed with it: the request protected right now
 * becomes the exempt unit, and any request exempted earlier is omitted from here on.
 */
export function applyPrefixChange(
  state: EngineState,
  exemptUnitIds: ReadonlySet<string>,
): EngineState {
  return { ...state, exemptUnitIds };
}

/**
 * Applies an activation: the chunks move from buffered to active memory, their units become
 * observed, and the exempt unit is refreshed (an activation is a prefix change).
 */
export function applyActivation(
  state: EngineState,
  chunks: readonly Chunk[],
  exemptUnitIds: ReadonlySet<string>,
): EngineState {
  if (chunks.length === 0) return state;
  const ids = new Set(chunks.map((chunk) => chunk.id));
  const observed = new Set(state.observedUnitIds);
  for (const chunk of chunks) for (const id of chunk.unitIds) observed.add(id);
  return applyPrefixChange(
    {
      observedUnitIds: observed,
      buffered: state.buffered.filter((chunk) => !ids.has(chunk.id)),
      observationTokens:
        state.observationTokens +
        chunks.reduce((total, chunk) => total + chunk.observationTokens, 0),
      exemptUnitIds: state.exemptUnitIds,
    },
    exemptUnitIds,
  );
}

/**
 * B33: units the request omits. Observed units go, except the request that was protected at
 * the latest prefix change. Its omission waits for the next prefix change, even once a newer
 * request exists, so a new run's first request still extends the previous one (B34).
 */
export function omittedUnitIds(state: EngineState): Set<string> {
  const omitted = new Set(state.observedUnitIds);
  for (const id of state.exemptUnitIds) omitted.delete(id);
  return omitted;
}
