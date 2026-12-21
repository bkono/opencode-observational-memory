import { estimateTokenCount } from "tokenx";
import { type ModelChain, type ModelText, withoutContinuationHints } from "./models.ts";
import { composeObservationExtractors } from "./upstream/built-in-extractors.ts";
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
  readonly priorTitle?: string;
}

export type Observed = ModelText & { readonly title?: string };

const PRIOR_TOKENS = 1_000;
const EXTRACTORS = composeObservationExtractors({ threadTitle: true, continuationHints: false });
const HOST_INSTRUCTION =
  'Lines labelled "Host <type>" are injected by OpenCode, not written by the user. Observe what they tell the assistant, but skip repeated reminders and ephemeral guidance.';
// A lead rebuilds who is doing what from these lines once the raw briefs leave its context.
const DELEGATION_INSTRUCTION = `When the assistant hands work to another agent, write one short line for each agent. Never one line for the batch, and never a retelling of the brief.
- An agent that will change files: the name or description it was launched under, its session ID where the transcript shows one, and the paths it owns, copied exactly as written.
- An agent that only reads, such as a reviewer or verifier: its description, its session ID and the commit, range or question it was given. Nothing more.
- A follow-up to an agent already recorded: its description or session ID and what changed, in a few words.
Keep what the agents must coordinate on: ownership exclusions, anything the assistant said it would supply or run, names or signatures one agent provides for another, and any permission, prohibition or exception about what an agent may run. State a boundary that several agents share once, naming the agents it applies to. State each distinct model once for the batch, naming which agents use it. The assistant uses these lines to keep writers apart and to follow up with the right agent, and nothing on disk records them. "Launched five workers on disjoint paths" is the failure: it drops the paths. Leave out implementation steps, reading lists, routine check recipes and repeated task background.`;
const INSTRUCTIONS = `${HOST_INSTRUCTION}\n\n${DELEGATION_INSTRUCTION}`;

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
      const instruction = input.priorTitle
        ? `${INSTRUCTIONS}\n\nCurrent OpenCode session title: ${JSON.stringify(input.priorTitle)}.`
        : INSTRUCTIONS;
      const system = buildObserverSystemPrompt(false, instruction, true, EXTRACTORS);
      const prior = priorObservations(input);
      const wasTruncated = estimateTokenCount(prior) > PRIOR_TOKENS;
      const context = wasTruncated
        ? truncateObservationsToTokenBudget(prior, PRIOR_TOKENS, estimateTokenCount)
        : prior;
      const { content } = buildObserverRequestMessage(
        context,
        {
          content: [
            { type: "text", text: `## New Message History to Observe\n\n${input.transcript}` },
          ],
        },
        {
          skipContinuationHints: true,
          wasTruncated,
          includeThreadTitle: true,
          extractors: EXTRACTORS,
        },
      );
      const { value, model, attempts } = await chain.run(
        `${system}\n\n---\n\n${content.map(({ text }) => text).join("")}`,
        (text) => {
          const parsed = parseObserverOutput(withoutContinuationHints(text), EXTRACTORS);
          if (parsed.degenerate || !parsed.observations.trim()) return;
          return {
            observations: parsed.observations,
            observationTokens: estimateTokenCount(parsed.observations),
            title: parsed.threadTitle,
          };
        },
        signal,
      );
      return { ...value, model, attempts };
    },
  };
}
