import { BLOCKING_BATCH_FACTOR, THRESHOLDS } from "./config.ts";
import {
  activatableChunks,
  applyActivation,
  computeStatus,
  type EngineState,
  selectActivationCount,
} from "./status.ts";
import {
  type Gates,
  type RunStart,
  runStartTrigger,
  type StepAction,
  shouldBuffer,
} from "./step.ts";
import { selectSafePrefix, type Unit } from "./units.ts";

export interface ActivationProfile {
  readonly pendingTokens: number;
  readonly atWakeOnly: boolean;
}

export const OBSERVER_BATCH_TOKENS = THRESHOLDS.bufferTokens * BLOCKING_BATCH_FACTOR;

export function observationBatches(units: readonly Unit[]): Unit[][] {
  const batches: Unit[][] = [];
  let batch: Unit[] = [];
  let tokens = 0;
  for (const unit of units) {
    if (batch.length && tokens + unit.tokens > OBSERVER_BATCH_TOKENS) {
      batches.push(batch);
      batch = [];
      tokens = 0;
    }
    batch.push(unit);
    tokens += unit.tokens;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

export function safetyBudget(window: number | undefined, overhead: number): number {
  if (window === undefined) return Infinity;
  const reserve = Math.min(window / 2, Math.max(16_000, window * 0.2));
  return Math.max(0, Math.floor(window - reserve - overhead));
}

export function decideProfileStep(
  units: readonly Unit[],
  state: EngineState,
  gates: Gates,
  profile: ActivationProfile,
  runStart: RunStart | undefined,
  budget: number,
): StepAction[] {
  const actions: StepAction[] = [];
  let status = computeStatus(units, state);
  const emergency = status.pendingTokens + status.observationTokens >= budget;
  const canPublish = runStart !== undefined || !profile.atWakeOnly;
  const atThreshold = status.pendingTokens >= profile.pendingTokens;
  const trigger = runStart
    ? runStartTrigger(runStart, { ...status, shouldObserve: atThreshold })
    : canPublish && atThreshold
      ? "threshold"
      : undefined;
  if (trigger && !emergency && status.canActivate) {
    const ready = activatableChunks(state, units);
    const count = selectActivationCount(ready, status.pendingTokens);
    const chunks = ready.slice(0, count);
    if (chunks.length) {
      actions.push({ kind: "activate", chunks, trigger });
      state = applyActivation(state, chunks, state.exemptUnitIds);
      status = computeStatus(units, state);
    }
  }
  if (emergency || status.unbufferedTokens >= THRESHOLDS.observationBlockAfter) {
    if (!gates.blockBackedOff) actions.push({ kind: "block", budget });
    else if (emergency && status.canActivate)
      actions.push({ kind: "activate", chunks: activatableChunks(state, units), trigger: "block" });
  } else if (
    gates.canObserve &&
    !gates.bufferInFlight &&
    !gates.bufferBackedOff &&
    shouldBuffer({ ...status, mustBlock: false })
  ) {
    const [batch] = observationBatches(selectSafePrefix(status.unbuffered));
    if (batch?.length) actions.push({ kind: "buffer", units: batch, bounded: true });
  }
  actions.push({ kind: "reflect", publish: canPublish || emergency });
  return actions;
}

export function planProfileBlocking(
  units: readonly Unit[],
  state: EngineState,
  canObserve: boolean,
  budget: number,
) {
  const before = computeStatus(units, state);
  const emergency = before.pendingTokens + before.observationTokens >= budget;
  const activate = emergency ? activatableChunks(state, units) : [];
  const after = computeStatus(units, applyActivation(state, activate, state.exemptUnitIds));
  const publish = after.pendingTokens + after.observationTokens >= budget;
  const batches =
    canObserve && (publish || after.unbufferedTokens >= THRESHOLDS.observationBlockAfter)
      ? observationBatches(selectSafePrefix(after.unbuffered.filter((unit) => unit.read)))
      : [];
  return { activate, batches, publish };
}
