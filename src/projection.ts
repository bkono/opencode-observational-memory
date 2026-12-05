import { omittedUnitIds } from "./engine/index.ts";
import { type HostState, renderHostState } from "./host-state.ts";
import type { MemorySnapshot, SectionInputs } from "./store.ts";
import { type IndexedTranscript, type RequestMessage, userMessage } from "./units.ts";
import {
  OBSERVATION_CONTEXT_INSTRUCTIONS,
  OBSERVATION_CONTEXT_PROMPT_THREAD,
  OBSERVATION_CONTINUATION_HINT,
} from "./upstream/context-prompts.ts";
import { addRelativeTimeToObservations } from "./upstream/date-utils.ts";
import {
  renderObservationGroupsForReflection,
  wrapInObservationGroup,
} from "./upstream/observation-groups.ts";
import { optimizeObservationsForContext } from "./upstream/optimize-observations.ts";

const CONTINUATION_REMINDER = `<system-reminder>${OBSERVATION_CONTINUATION_HINT.replace(
  " If a suggested response is provided, follow it naturally.",
  "",
)}</system-reminder>`;
const RECALL_INSTRUCTIONS = `## Recalling raw history

Each observation group above shows a \`_range: \`first:last\`_\` of unit ids. The raw messages behind any group are still available. When you need exact wording, a tool result, or file contents you already saw, call \`om_recall\` with that range (or a search \`query\`) instead of re-running the tool. Re-run a tool only when its result may have changed since.`;

interface DayKey {
  readonly iso: string;
}

export function timeFormats(zone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  return {
    zone,
    day: new Intl.DateTimeFormat("sv-SE", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }),
    timestamp: new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
      timeZoneName: "short",
    }),
  };
}

export function activeObservations(inputs: SectionInputs): string {
  return [
    inputs.reflection?.observations.trim(),
    ...inputs.chunks.map(({ observations, range, id }) =>
      observations.trim() ? wrapInObservationGroup(observations, range, id) : "",
    ),
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function renderObservations(inputs: SectionInputs, day: DayKey): string {
  const observations = activeObservations(inputs);
  const rendered =
    renderObservationGroupsForReflection(observations, { includeReflectionKind: true }) ??
    optimizeObservationsForContext(observations);
  return addRelativeTimeToObservations(rendered, new Date(`${day.iso}T12:00:00Z`), "UTC").trim();
}

function renderBlock(inputs: SectionInputs, day: DayKey): string {
  const parts = [
    `${OBSERVATION_CONTEXT_PROMPT_THREAD}\n\n${OBSERVATION_CONTEXT_INSTRUCTIONS}\n\n${RECALL_INSTRUCTIONS}`,
    `<observations>\n${renderObservations(inputs, day)}\n</observations>`,
  ];
  return parts.join("\n\n");
}

export function createProjection(dayFormat: Intl.DateTimeFormat) {
  let memo: { key: string; block: string } | undefined;
  return (
    { entries, unitsById }: IndexedTranscript,
    { engine, section }: MemorySnapshot,
    now: number,
    hostState?: HostState,
  ) => {
    const output: RequestMessage[] = [];
    const emitted = new Map<string, string | undefined>();
    const omitted = omittedUnitIds(engine);
    if (section) {
      const day = { iso: dayFormat.format(now) };
      const key = JSON.stringify([
        section.chunks.map((chunk) => chunk.id),
        section.reflection?.id,
        day.iso,
      ]);
      if (memo?.key !== key) memo = { key, block: renderBlock(section, day) };
      const state = renderHostState(entries, omitted, hostState);
      output.push(
        userMessage(
          `<observational-memory>\n${memo.block}${state}\n</observational-memory>`,
          CONTINUATION_REMINDER,
        ),
      );
    }
    for (const entry of entries) {
      if (entry.kind === "passthrough") {
        output.push(entry.message);
      } else if (!omitted.has(entry.owner.id)) {
        if (entry.kind === "head") {
          const unit = unitsById.get(entry.owner.id);
          const marker = unit?.marker;
          if (unit?.role === "user") emitted.set(unit.id, marker);
          if (marker) output.push(userMessage(`<system-reminder>${marker}</system-reminder>`));
          output.push(entry.owner.message);
        } else {
          output.push(entry.message);
        }
      }
    }
    return { messages: output, emitted };
  };
}
