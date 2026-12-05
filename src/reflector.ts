import { estimateTokenCount } from "tokenx";
import {
  type Attempt,
  ChainError,
  type ModelChain,
  type ModelText,
  withoutContinuationHints,
} from "./models.ts";
import { composeReflectionExtractors } from "./upstream/built-in-extractors.ts";
import {
  buildReflectorPrompt,
  buildReflectorSystemPrompt,
  parseReflectorOutput,
  validateCompression,
} from "./upstream/reflector-agent.ts";

export interface ReflectInput {
  readonly mode: "buffer" | "sync";
  readonly observations: string;
  readonly targetTokens: number;
}

const LEVELS = [1, 2, 3, 4] as const;
const EXTRACTORS = composeReflectionExtractors({ continuationHints: false });

export type Reflected = ModelText & { readonly level: (typeof LEVELS)[number] };

export function createReflector(chain: ModelChain) {
  return {
    available: () => chain.available(),
    async run(input: ReflectInput & { readonly signal: AbortSignal }): Promise<Reflected> {
      const { signal } = input;
      signal.throwIfAborted();
      await chain.refresh();
      signal.throwIfAborted();
      const system = buildReflectorSystemPrompt(undefined, EXTRACTORS);
      const attempts: Attempt[] = [];
      let best: Omit<Reflected, "attempts"> | undefined;
      for (const level of LEVELS) {
        const prompt = buildReflectorPrompt(input.observations, undefined, level, true, EXTRACTORS);
        const result = await chain
          .run(`${system}\n\n---\n\n${prompt}`, (text) => text, signal)
          .catch((error: unknown) => {
            throw error instanceof ChainError
              ? new ChainError([...attempts, ...error.attempts])
              : error;
          });
        attempts.push(...result.attempts);
        const parsed = parseReflectorOutput(
          withoutContinuationHints(result.value),
          input.observations,
          EXTRACTORS,
        );
        if (parsed.degenerate || !parsed.observations.trim()) {
          attempts.push({
            model: result.model,
            kind: "unusable",
            message: `No usable reflection at level ${level}`,
          });
          continue;
        }
        const observationTokens = estimateTokenCount(parsed.observations);
        const output = {
          observations: parsed.observations,
          observationTokens,
          model: result.model,
          level,
        };
        if (validateCompression(observationTokens, input.targetTokens))
          return { ...output, attempts };
        if (!best || observationTokens < best.observationTokens) best = output;
      }
      if (!best) throw new ChainError(attempts);
      return { ...best, attempts };
    },
  };
}
