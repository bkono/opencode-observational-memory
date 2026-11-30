/**
 * A unit is one stored row as the engine sees it (plan §6.1): a user message, or an assistant
 * message plus the tool messages that answer it. The engine never reads content; the host
 * adapter builds units from OpenCode messages and counts their tokens.
 */
export interface UnitInput {
  /** Stored message id of the unit's head message. Coverage is by this id only (B9). */
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly tokens: number;
  /** Whether the observer may ever see this unit. Unobservable units stay raw. */
  readonly observable: boolean;
  /** Tool calls the unit's assistant message made. */
  readonly toolCallIds: readonly string[];
  /** Tool calls the unit carries results for. */
  readonly toolResultIds: readonly string[];
  /** The assistant response was aborted or errored, so its calls will never get results (B13). */
  readonly failed?: boolean;
  /**
   * A user-role row the host added rather than the person (fork notice, inbox, background
   * result, other synthetic rows). It is never the protected request (B33).
   */
  readonly injected?: boolean;
  /**
   * A goal-continuation row (`metadata.source === "goal"`). The newest one is pinned raw next to
   * the protected request so the goal objective survives omission (Decision 6).
   */
  readonly goal?: boolean;
}

export interface Unit extends UnitInput {
  /** Whether the model has seen everything in this unit (B14). */
  readonly read: boolean;
}

/**
 * B14, the read rule. A unit is read once an assistant unit follows it. An assistant unit is
 * also read on its own when it carries no tool results: the model wrote all of it. Tool
 * results inside an assistant unit are unread until a later assistant unit exists, which is
 * Pi's rule for its separate tool-result entries. Structural, so it survives restarts and
 * aborted runs.
 */
export function applyReadRule<T extends UnitInput>(
  units: readonly T[],
): (T & { readonly read: boolean })[] {
  let lastAssistant = -1;
  units.forEach((unit, index) => {
    if (unit.role === "assistant") lastAssistant = index;
  });
  return units.map((unit, index) => ({
    ...unit,
    read: index < lastAssistant || (unit.role === "assistant" && unit.toolResultIds.length === 0),
  }));
}

/**
 * B13, the safe prefix: the longest prefix in which every live tool call has its result.
 * A new user or assistant unit turns calls still open into orphans that will never be paired,
 * so they stop holding the prefix (Mastra treats only the newest pending call as live). Calls
 * on a failed response never get results and are ignored.
 */
export function selectSafePrefix<T extends UnitInput>(units: readonly T[]): T[] {
  const open = new Set<string>();
  let safeLength = 0;
  units.forEach((unit, index) => {
    open.clear();
    if (!unit.failed) for (const id of unit.toolCallIds) open.add(id);
    for (const id of unit.toolResultIds) open.delete(id);
    if (open.size === 0) safeLength = index + 1;
  });
  return units.slice(0, safeLength);
}

/**
 * B33: the request that started the current (or last) run, the newest user unit the person
 * wrote. It stays raw while the run works, even once observed.
 */
export function protectedRequestId(units: readonly UnitInput[]): string | undefined {
  for (let index = units.length - 1; index >= 0; index -= 1) {
    const unit = units[index];
    if (unit?.role === "user" && !unit.injected) return unit.id;
  }
  return undefined;
}

/**
 * B33 plus Decision 6: the units a prefix change pins raw, the protected request and the newest
 * goal-continuation unit. They stay raw until the next prefix change re-pins.
 */
export function exemptUnitIds(units: readonly UnitInput[]): ReadonlySet<string> {
  const exempt = new Set<string>();
  const request = protectedRequestId(units);
  if (request !== undefined) exempt.add(request);
  const goal = units.findLast((unit) => unit.goal === true);
  if (goal) exempt.add(goal.id);
  return exempt;
}

/**
 * Decision 2: the unit that starts the current run, the newest user-role unit (injected
 * included) with no assistant unit after it. Undefined mid-run. Retries of a run's first step
 * see the same anchor, so the runtime memoizes run start on this id.
 */
export function runAnchorId(units: readonly UnitInput[]): string | undefined {
  const last = units.at(-1);
  return last?.role === "user" ? last.id : undefined;
}
