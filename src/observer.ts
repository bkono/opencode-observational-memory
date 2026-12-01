import { estimateTokenCount } from "tokenx";
import type { ModelChain, ModelText } from "./models.ts";
import {
  composeObservationExtractors,
  filterObserverExtractors,
} from "./upstream/built-in-extractors.ts";
import {
  buildObserverRequestMessage,
  buildObserverSystemPrompt,
  parseObserverOutput,
} from "./upstream/observer-agent.ts";
import { truncateObservationsToTokenBudget } from "./upstream/truncate.ts";

export interface ObserveInput {
  readonly mode: "buffer" | "block";
  readonly transcript: string;
  readonly active: string;
  readonly buffered: readonly string[];
  readonly priorTask?: string;
  readonly priorSuggestion?: string;
  readonly priorTitle?: string;
}

export type Observed = ModelText & { readonly title?: string };

const PRIOR_TOKENS = 1_000;
const EXTRACTORS = composeObservationExtractors({ threadTitle: true });
const HOST_INSTRUCTION =
  'Lines labelled "Host <type>" are injected by OpenCode, not written by the user. Observe what they tell the assistant, but skip repeated reminders and ephemeral guidance.';
const CONTINUATION_INSTRUCTION =
  "<current-task> and <suggested-response> describe the primary assistant's work for the user, never your observation work.";

function priorObservations(input: ObserveInput): string {
  const active = input.active.trim();
  if (input.mode === "block" || input.buffered.length === 0) return active;
  const pending = input.buffered.join("\n\n");
  return active ? `${active}\n\n--- BUFFERED (pending activation) ---\n\n${pending}` : pending;
}

export function createObserver(chain: ModelChain) {
  return {
    available: () => chain.available(),
    async run(input: ObserveInput & { readonly signal: AbortSignal }): Promise<Observed> {
      const { signal } = input;
      signal.throwIfAborted();
      await chain.refresh();
      signal.throwIfAborted();
      const buffered = input.mode === "buffer";
      const extractors = filterObserverExtractors(EXTRACTORS, buffered);
      const instruction = buffered
        ? HOST_INSTRUCTION
        : `${HOST_INSTRUCTION}\n\n${CONTINUATION_INSTRUCTION}`;
      const system = buildObserverSystemPrompt(false, instruction, true, extractors);
      const prior = priorObservations(input);
      const wasTruncated = estimateTokenCount(prior) > PRIOR_TOKENS;
      const context = wasTruncated
        ? truncateObservationsToTokenBudget(prior, PRIOR_TOKENS, estimateTokenCount)
        : prior;
      const priorTask = buffered ? undefined : input.priorTask;
      const priorSuggestion = buffered ? undefined : input.priorSuggestion;
      const { content } = buildObserverRequestMessage(
        context,
        {
          content: [
            { type: "text", text: `## New Message History to Observe\n\n${input.transcript}` },
          ],
        },
        {
          skipContinuationHints: buffered,
          priorCurrentTask: priorTask,
          priorSuggestedResponse: priorSuggestion,
          priorThreadTitle: buffered ? undefined : input.priorTitle,
          priorExtractedValues: {
            "current-task": priorTask,
            "suggested-response": priorSuggestion,
            "thread-title": input.priorTitle,
          },
          wasTruncated,
          includeThreadTitle: true,
          extractors,
        },
      );
      const { value, model, attempts } = await chain.run(
        `${system}\n\n---\n\n${content.map(({ text }) => text).join("")}`,
        (text) => {
          const parsed = parseObserverOutput(text, extractors);
          if (parsed.degenerate || !parsed.observations.trim()) return;
          return {
            observations: parsed.observations,
            observationTokens: estimateTokenCount(parsed.observations),
            task: buffered ? undefined : parsed.currentTask,
            suggestion: buffered ? undefined : parsed.suggestedContinuation,
            title: parsed.threadTitle,
          };
        },
        signal,
      );
      return { ...value, model, attempts };
    },
  };
}
