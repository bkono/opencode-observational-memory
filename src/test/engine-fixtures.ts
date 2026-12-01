import {
  activatableChunks,
  applyActivation,
  applyBuffer,
  applyDiscard,
  applyReadRule,
  type Chunk,
  decideStep,
  EMPTY_STATE,
  type EngineState,
  exemptUnitIds,
  type Gates,
  observationRevisions,
  planBlocking,
  type StepAction,
  staleChunkIds,
  type Unit,
  type UnitInput,
} from "../engine/index.ts";

export function user(id: string, tokens = 10, extra: Partial<UnitInput> = {}): UnitInput {
  return {
    id,
    revision: id,
    role: "user",
    tokens,
    observable: true,
    toolCallIds: [],
    toolResultIds: [],
    ...extra,
  };
}

/** An assistant unit. `tool` makes it a call plus its result in the same unit. */
export function assistant(
  id: string,
  tokens = 10,
  extra: Partial<UnitInput> & { tool?: boolean } = {},
): UnitInput {
  const { tool, ...rest } = extra;
  return {
    id,
    revision: id,
    role: "assistant",
    tokens,
    observable: true,
    toolCallIds: tool ? [`call-${id}`] : [],
    toolResultIds: tool ? [`call-${id}`] : [],
    ...rest,
  };
}

/** Units with the read rule applied, as the runtime hands them to the engine. */
export function read(...units: UnitInput[]): Unit[] {
  return applyReadRule(units);
}

export function chunk(
  id: string,
  unitIds: string[],
  messageTokens: number,
  observationTokens = 100,
): Chunk {
  return {
    id,
    unitIds,
    unitRevisions: Object.fromEntries(unitIds.map((id) => [id, id])),
    messageTokens,
    observationTokens,
  };
}

export function withState(partial: Partial<EngineState> & { observed?: string[] }): EngineState {
  const { observed, ...rest } = partial;
  return { ...EMPTY_STATE, observedUnitIds: new Set(observed ?? []), ...rest };
}

export const OPEN: Gates = Object.freeze({
  canObserve: true,
  bufferInFlight: false,
  bufferBackedOff: false,
  blockBackedOff: false,
});

/**
 * A pure driver for scenario specs: an instant observer that turns observed units into a chunk
 * whose observations are a tenth of their tokens. Buffering completes before the next step,
 * like Pi's `om.settled()` between tool steps.
 */
export class Simulation {
  units: UnitInput[] = [];
  state: EngineState = EMPTY_STATE;
  readonly log: StepAction["kind"][] = [];
  private seq = 0;
  gates: Gates = OPEN;

  constructor(...initial: UnitInput[]) {
    this.units.push(...initial);
  }

  view(): Unit[] {
    return applyReadRule(this.units);
  }

  /** Appends units and runs one step on the result. */
  step(...appended: UnitInput[]): StepAction[] {
    this.units.push(...appended);
    const units = this.view();
    const stale = staleChunkIds(this.state, new Map(units.map((unit) => [unit.id, unit])));
    this.state = applyDiscard(this.state, stale);
    const actions = decideStep(units, this.state, this.gates);
    for (const action of actions) this.perform(action, units);
    return actions;
  }

  /** One tool step: an assistant unit carrying a call and its result. */
  toolStep(tokens: number): StepAction[] {
    this.seq += 1;
    return this.step(assistant(`a${this.seq}`, tokens, { tool: true }));
  }

  private observe(units: readonly Unit[]): Chunk {
    const tokens = units.reduce((total, unit) => total + unit.tokens, 0);
    this.seq += 1;
    return {
      id: `c${this.seq}`,
      unitIds: units.map(({ id }) => id),
      unitRevisions: observationRevisions(units),
      messageTokens: tokens,
      observationTokens: Math.ceil(tokens / 10),
    };
  }

  private perform(action: StepAction, units: Unit[]): void {
    this.log.push(action.kind);
    switch (action.kind) {
      case "buffer":
        this.state = applyBuffer(this.state, this.observe(action.units));
        return;
      case "activate":
        this.state = applyActivation(this.state, action.chunks, exemptUnitIds(units));
        return;
      case "block": {
        const plan = planBlocking(units, this.state, this.gates.canObserve);
        this.state = applyActivation(this.state, plan.activate, exemptUnitIds(units));
        for (const batch of plan.batches) this.state = applyBuffer(this.state, this.observe(batch));
        this.state = applyActivation(
          this.state,
          activatableChunks(this.state, units),
          exemptUnitIds(units),
        );
        return;
      }
      case "reflect":
        return;
    }
  }
}
