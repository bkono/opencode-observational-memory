import type { Plugin } from "@opencode/plugin";
import { z } from "zod";
import type { SessionID } from "./host.ts";
import type { MemorySnapshot } from "./store.ts";
import { truncateByTokens, unitRenderer } from "./transcript.ts";
import type { IndexedTranscript, RowFactIndex } from "./units.ts";

export const RECALL_TOOL = "om_recall";
export const HISTORY_READ_TOOL = "opencode_session_read";
const CODE_HISTORY_READ_TOOL = "opencode.session.read";
const HISTORY_SEARCH_TOOL = "opencode_session_search";
const CODE_HISTORY_SEARCH_TOOL = "opencode.session.search";
export const RECALL_UNAVAILABLE = "Raw history is unavailable on this request.";
const RECALL = { totalTokens: 20_000, toolResultTokens: 8_000, reasoningChars: 4_000, hits: 5 };
const MATCH_CAPS = { toolResultTokens: RECALL.toolResultTokens, reasoningChars: 2_000 };
const inputSchema = z.strictObject({ range: z.string().optional(), query: z.string().optional() });

export type RecallAccess = "direct" | "code";

export interface RecallSource {
  readonly sessionID: SessionID;
  readonly transcript?: IndexedTranscript;
  readonly facts: RowFactIndex;
  readonly zone: string;
  readonly snapshot: Pick<MemorySnapshot, "aliases" | "ancestry" | "index">;
  readonly compacted?: boolean;
  readonly access?: RecallAccess;
}

interface Target {
  readonly sessionID: string;
  readonly first: string;
  readonly last: string;
}

const quote = JSON.stringify;
const reverse = (aliases: ReadonlyMap<string, string>) =>
  new Map(Array.from(aliases, ([visible, canonical]) => [canonical, visible]));

function rangeTargets(src: RecallSource, first: string, last: string): Target[] {
  const { aliases, ancestry, index } = src.snapshot;
  const parents = ancestry.map(({ sessionID, aliases }) => ({
    sessionID,
    refs: reverse(aliases),
  }));
  const local = reverse(aliases);
  function localId(id: string) {
    return (
      src.transcript?.unitsById.get(id)?.visibleId ??
      local.get(id) ??
      (!parents.length || (index.pos.has(id) && !parents.some(({ refs }) => refs.has(id)))
        ? id
        : undefined)
    );
  }
  const localFirst = localId(first);
  const localLast = localId(last);
  if (localFirst && localLast) {
    return [{ sessionID: src.sessionID, first: localFirst, last: localLast }];
  }
  for (const { sessionID, refs } of parents) {
    const start = refs.get(first);
    const end = refs.get(last);
    if (start && end) return [{ sessionID, first: start, last: end }];
  }
  const root = parents.at(-1)?.sessionID ?? src.sessionID;
  function endpoint(id: string, here: string | undefined) {
    if (here) return { sessionID: src.sessionID, id: here };
    for (const { sessionID, refs } of parents) {
      const visible = refs.get(id);
      if (visible) return { sessionID, id: visible };
    }
    return { sessionID: root, id };
  }
  const start = endpoint(first, localFirst);
  const end = endpoint(last, localLast);
  return start.sessionID === end.sessionID
    ? [{ sessionID: start.sessionID, first: start.id, last: end.id }]
    : [start, end].map(({ sessionID, id }) => ({ sessionID, first: id, last: id }));
}

function rangePointer(src: RecallSource, first: string, last: string): string {
  const targets = rangeTargets(src, first, last);
  const tool = src.access === "direct" ? HISTORY_READ_TOOL : CODE_HISTORY_READ_TOOL;
  const prefix = `Range ${first}:${last} is outside the current transcript.`;
  if (!src.access) {
    const sessions = [...new Set(targets.map(({ sessionID }) => sessionID))].join(", ");
    return `${prefix} In ${sessions}, enable experimental.sqlite_fts: true to use ${CODE_HISTORY_READ_TOOL}.`;
  }
  return [
    prefix,
    ...targets.map(({ sessionID, first, last }) => {
      const call = `${tool}({ sessionID: ${quote(sessionID)}, messageID: ${quote(first)}, direction: "around", limit: 50, full: true })`;
      return `Use ${src.access === "direct" ? "" : "Code Mode "}\`${call}\`, then \`direction: "after"\` from the returned \`newer\` cursor until \`${last}\`.`;
    }),
  ].join("\n");
}

function searchPointer(src: RecallSource, query: string): string {
  if (!src.access) return "Enable experimental.sqlite_fts: true to search older history.";
  const tool = src.access === "direct" ? HISTORY_SEARCH_TOOL : CODE_HISTORY_SEARCH_TOOL;
  const fallbacks = new Set(src.snapshot.ancestry.map(({ sessionID }) => sessionID));
  fallbacks.delete(src.sessionID);
  const call = (id: string) => `\`${tool}({ sessionID: ${quote(id)}, query: ${quote(query)} })\``;
  const first = `Search older history with ${call(src.sessionID)}.`;
  return fallbacks.size
    ? `${first} If there is no match, try ${[...fallbacks].map(call).join(", ")} in that order.`
    : first;
}

type IndexedUnit = IndexedTranscript["units"][number];

export function recall(src: RecallSource, input: unknown): string {
  const args = inputSchema.safeParse(input);
  const range = args.data?.range?.trim();
  const query = args.data?.query?.trim();
  if (!range && !query) return "Pass a range from an observation group or a query.";
  const { transcript } = src;
  const units = transcript?.units ?? [];
  const render = transcript && unitRenderer(transcript, src.facts, src.zone, RECALL);
  const block = (unit: IndexedUnit) => `[unit ${unit.visibleId}]\n${render?.(unit.id) ?? ""}`;
  let blocks: string[];
  if (range) {
    const positions = new Map(units.map(({ id }, i) => [id, i]));
    blocks = range.split(",").flatMap((segment) => {
      const [first, last = first, extra] = segment.split(":").map((id) => id.trim());
      if (!first || !last || extra !== undefined) return [];
      const canonFirst = src.snapshot.aliases.get(first) ?? first;
      const canonLast = src.snapshot.aliases.get(last) ?? last;
      const start = positions.get(canonFirst);
      const end = positions.get(canonLast);
      if (start !== undefined && end !== undefined && start <= end)
        return units.slice(start, end + 1).map(block);
      return [rangePointer(src, canonFirst, canonLast)];
    });
  } else if (query) {
    const needle = query.toLowerCase();
    const match = transcript && unitRenderer(transcript, src.facts, src.zone, MATCH_CAPS);
    const selected = new Set<number>();
    let hits = 0;
    for (let i = units.length - 1; i >= 0 && hits < RECALL.hits; i--) {
      const unit = units[i];
      if (!unit || !match?.(unit.id).toLowerCase().includes(needle)) continue;
      hits++;
      for (
        let neighbour = Math.max(i - 1, 0);
        neighbour <= Math.min(i + 1, units.length - 1);
        neighbour++
      )
        selected.add(neighbour);
    }
    blocks = units.filter((_, i) => selected.has(i)).map(block);
    if (!blocks.length && transcript)
      blocks.push("No matching raw history in the current transcript.");
    if (src.compacted || !transcript) blocks.push(searchPointer(src, query));
  } else {
    blocks = [];
  }
  return truncateByTokens(blocks.join("\n\n") || RECALL_UNAVAILABLE, RECALL.totalTokens);
}

export async function attachRecall(
  tool: Pick<Plugin.Context["tool"], "transform">,
  execute: (sessionID: SessionID, input: unknown) => Promise<string>,
): Promise<void> {
  await tool.transform((editor) =>
    editor.add({
      name: RECALL_TOOL,
      options: { codemode: false },
      description:
        "Read raw messages summarized by observational memory. Pass an observation group range or a search query.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          range: {
            type: "string",
            description: "First:last unit ids. Separate ranges with commas.",
          },
          query: { type: "string", description: "Case-insensitive text to find in raw history." },
        },
      },
      execute: async (input, { sessionID }) => ({ content: await execute(sessionID, input) }),
    }),
  );
}
