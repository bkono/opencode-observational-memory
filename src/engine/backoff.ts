/** Background work that backs off independently after a failure (B44). */
export type BackoffKind = "buffer" | "block" | "reflect";

export interface BackoffEntry {
  /** No new attempt of this kind before this time. */
  readonly until: number;
  /** The delay that produced `until`; the next failure doubles it. */
  readonly ms: number;
}

export type Backoff = Readonly<Partial<Record<BackoffKind, BackoffEntry>>>;

export const BACKOFF_START_MS = 60_000;
export const BACKOFF_MAX_MS = 15 * 60_000;

export function isBackedOff(backoff: Backoff, kind: BackoffKind, now: number): boolean {
  const entry = backoff[kind];
  return entry !== undefined && now < entry.until;
}

/** B44: the first failure waits 60 s; each further failure doubles it, up to 15 min. */
export function recordFailure(backoff: Backoff, kind: BackoffKind, now: number): Backoff {
  const previous = backoff[kind];
  const ms = previous ? Math.min(previous.ms * 2, BACKOFF_MAX_MS) : BACKOFF_START_MS;
  return { ...backoff, [kind]: { until: now + ms, ms } };
}

/** B44: a success resets that kind only. */
export function recordSuccess(backoff: Backoff, kind: BackoffKind): Backoff {
  if (!(kind in backoff)) return backoff;
  const { [kind]: _reset, ...rest } = backoff;
  return rest;
}
