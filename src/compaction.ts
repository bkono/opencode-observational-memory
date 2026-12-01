import {
  activatableChunks,
  blockingBatches,
  type EngineState,
  protectedRequestId,
  selectSafePrefix,
  THRESHOLDS,
  type Unit,
} from "./engine/index.ts";

export const OM_POINTER = "Earlier conversation is recorded in Observational Memory.";

export type CompactionFallback = "native-checkpoint" | "retained-tail-over-cap";

export function chooseKeep<T extends Unit>(units: readonly T[], covered: ReadonlySet<string>) {
  const protectedId = protectedRequestId(units);
  return units.find(({ id }) => id === protectedId || !covered.has(id)) ?? units.at(-1);
}

export function retainedTailFits(units: readonly Unit[], cap: number): boolean {
  const protectedId = protectedRequestId(units);
  return (
    (protectedId !== undefined && units[0]?.id === protectedId) ||
    units.reduce((total, unit) => total + unit.tokens, 0) <= cap
  );
}

export function planCompaction(
  units: readonly Unit[],
  state: EngineState,
  {
    canObserve,
    background,
    windowTokens,
    unretainable,
  }: {
    canObserve: boolean;
    background: boolean;
    windowTokens?: number;
    unretainable: ReadonlySet<string>;
  },
) {
  const cap = windowTokens === undefined ? Infinity : Math.floor(windowTokens * 0.4);
  const protectedId = protectedRequestId(units);
  let cut = units.length;
  let kept = 0;
  while (cut > 0 && kept < THRESHOLDS.retentionFloor) {
    const unit = units[cut - 1];
    if (!unit || kept + unit.tokens > cap) break;
    kept += unit.tokens;
    cut--;
  }
  cut = Math.max(cut, units.findLastIndex(({ id }) => unretainable.has(id)) + 1);
  const protectedAt = units.findIndex(({ id }) => id === protectedId);
  if (protectedAt >= 0) cut = Math.min(cut, protectedAt);
  const prefix = units.slice(0, cut);
  const older = new Set((background ? units : prefix).map(({ id }) => id));
  const activate = activatableChunks(state, units).filter(({ unitIds }) =>
    unitIds.some((id) => older.has(id)),
  );
  const covered = new Set([
    ...state.observedUnitIds,
    ...state.buffered.flatMap(({ unitIds }) => unitIds),
  ]);
  const batches = canObserve
    ? blockingBatches(
        selectSafePrefix(prefix.filter((u) => u.observable && u.read && !covered.has(u.id))),
      )
    : [];
  return { activate, batches, cap };
}
