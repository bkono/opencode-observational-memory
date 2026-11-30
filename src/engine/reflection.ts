import { THRESHOLDS, type Thresholds } from "./config.ts";

export type ReflectionDecision = "none" | "start-buffer" | "activate-buffer" | "sync";

export interface ReflectionInput {
  /** Size of active memory in observation tokens. */
  readonly observationTokens: number;
  /** A buffered reflection exists and its basis is still current (B28). */
  readonly hasBufferedReflection: boolean;
  readonly reflectionInFlight: boolean;
}

/**
 * B25, Mastra's reflection policy: buffer in the background from `reflectionBufferAt`, swap the
 * buffered reflection in at `reflectionTokens`, and block only at `reflectionBlockAfter` with
 * nothing buffered.
 */
export function decideReflection(
  input: ReflectionInput,
  t: Thresholds = THRESHOLDS,
): ReflectionDecision {
  const { observationTokens, hasBufferedReflection, reflectionInFlight } = input;
  if (observationTokens >= t.reflectionTokens) {
    if (hasBufferedReflection) return "activate-buffer";
    if (observationTokens >= t.reflectionBlockAfter) return "sync";
    return reflectionInFlight ? "none" : "start-buffer";
  }
  if (observationTokens >= t.reflectionBufferAt && !hasBufferedReflection && !reflectionInFlight) {
    return "start-buffer";
  }
  return "none";
}
