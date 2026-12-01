import { calculateProjectedMessageRemoval } from "../upstream/thresholds.ts";
import { THRESHOLDS, type Thresholds } from "./config.ts";
import type { Unit, UnitInput } from "./units.ts";

/** One observer result covering a run of units. */
export interface Chunk {
  readonly id: string;
  /** Covered unit ids, in order (B9). */
  readonly unitIds: readonly string[];
  readonly unitRevisions: Readonly<Record<string, string>>;
  /** Message tokens of the covered units when observed. */
  readonly messageTokens: number;
  /** Tokens of the observations themselves. */
  readonly observationTokens: number;
}

/** The slice of OM state the decisions read. The store (phase 4) replays it from records. */
export interface EngineState<Buffered extends Chunk = Chunk> {
  /** Units covered by any activated chunk, folded into a reflection or not. */
  readonly observedUnitIds: ReadonlySet<string>;
  /** Buffered chunks not yet activated or discarded, in creation order. */
  readonly buffered: readonly Buffered[];
  /** Size of active memory (reflection plus active chunks), in observation tokens. */
  readonly observationTokens: number;
  /** Units pinned raw at the latest prefix change (B33). */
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

export function conversationTokens(units: readonly Unit[]): number {
  return units.length === 0 ? 0 : units.reduce((total, unit) => total + unit.tokens, 24);
}

export function computeStatus(
  units: readonly Unit[],
  state: EngineState,
  t: Thresholds = THRESHOLDS,
): Status {
  const unobserved = units.filter((unit) => unit.observable && !state.observedUnitIds.has(unit.id));
  const covered = new Set(state.buffered.flatMap((chunk) => chunk.unitIds));
  const unbuffered = unobserved.filter((unit) => !covered.has(unit.id));
  const pendingTokens = conversationTokens(unobserved);
  return {
    pendingTokens,
    unbufferedTokens: conversationTokens(unbuffered),
    unobserved,
    unbuffered,
    shouldObserve: pendingTokens >= t.messageTokens,
    inBand: pendingTokens >= t.messageTokens && pendingTokens < t.observationBlockAfter,
    mustBlock: pendingTokens >= t.observationBlockAfter,
    canActivate: activatableChunks(state, units).length > 0,
    observationTokens: state.observationTokens,
  };
}

export function isStaleObservation(
  observation: Pick<Chunk, "unitRevisions">,
  units: ReadonlyMap<string, UnitInput>,
): boolean {
  return Object.entries(observation.unitRevisions).some(([id, revision]) => {
    const unit = units.get(id);
    return !unit?.observable || unit.revision !== revision;
  });
}

export function observationRevisions(units: readonly UnitInput[]): Chunk["unitRevisions"] {
  return Object.fromEntries(
    units.map(({ id, revision }) => {
      if (revision === undefined) throw new Error("Cannot observe a unit without a revision");
      return [id, revision];
    }),
  );
}

export function staleChunkIds(state: EngineState, units: ReadonlyMap<string, UnitInput>): string[] {
  return state.buffered.filter((chunk) => isStaleObservation(chunk, units)).map(({ id }) => id);
}

/** B14/B15: live buffered chunks, in order, up to the first one that covers an unread unit. */
export function activatableChunks(state: EngineState, units: readonly Unit[]): Chunk[] {
  const unread = new Set(units.filter((unit) => !unit.read).map((unit) => unit.id));
  const ready: Chunk[] = [];
  for (const chunk of state.buffered) {
    if (chunk.unitIds.some((id) => unread.has(id))) break;
    ready.push(chunk);
  }
  return ready;
}

export function applyBuffer<Buffered extends Chunk>(
  state: EngineState<Buffered>,
  chunk: Buffered,
): EngineState<Buffered> {
  const covered = new Set(state.buffered.flatMap(({ unitIds }) => unitIds));
  for (const id of chunk.unitIds) {
    if (covered.has(id) || state.observedUnitIds.has(id)) {
      throw new Error("A buffered chunk must cover unobserved, unbuffered units");
    }
    covered.add(id);
  }
  return { ...state, buffered: [...state.buffered, chunk] };
}

export function applyDiscard<Buffered extends Chunk>(
  state: EngineState<Buffered>,
  chunkIds: readonly string[],
): EngineState<Buffered> {
  const discarded = new Set(chunkIds);
  return { ...state, buffered: state.buffered.filter(({ id }) => !discarded.has(id)) };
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

export function applyPrefixChange<Buffered extends Chunk>(
  state: EngineState<Buffered>,
  exemptUnitIds: ReadonlySet<string>,
): EngineState<Buffered> {
  return { ...state, exemptUnitIds };
}

export function applyActivation<Buffered extends Chunk>(
  state: EngineState<Buffered>,
  chunks: readonly Chunk[],
  exemptUnitIds: ReadonlySet<string>,
): EngineState<Buffered> {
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

export function omittedUnitIds(state: EngineState): Set<string> {
  const omitted = new Set(state.observedUnitIds);
  for (const id of state.exemptUnitIds) omitted.delete(id);
  return omitted;
}
