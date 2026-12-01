export interface SessionTarget {
  readonly sessionID: string;
  readonly directory: string;
}

export function sameSessionTarget(
  first: SessionTarget | undefined,
  second: SessionTarget | undefined,
): boolean {
  return first?.sessionID === second?.sessionID && first?.directory === second?.directory;
}
