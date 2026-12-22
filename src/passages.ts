import { estimateTokenCount } from "tokenx";
import { type RenderedPart, renderParts, unitEntries } from "./transcript.ts";
import type { IndexedTranscript, RowFactIndex } from "./units.ts";

export const RECALL_TOOL = "om_recall";
export const RECALL = { totalTokens: 20_000, toolResultTokens: 8_000, reasoningChars: 4_000 };
const SEARCH_REASONING = 2_000;
const HITS = 5;
const PAGE = { chars: 12_000, lines: 1_500 };
const LEAD = { chars: 4_000, lines: 500 };

// OpenCode may spill at 50 KiB or 2,000 lines, independently of OM's token limit.
function fits(text: string) {
  return (
    Buffer.byteLength(text) <= 48 * 1024 &&
    text.split("\n").length <= 1_900 &&
    estimateTokenCount(text) <= RECALL.totalTokens
  );
}

interface Source {
  readonly range: string;
  readonly part: number;
}

function heading(id: string, part: RenderedPart, parts: readonly RenderedPart[]) {
  const call =
    part.type === "tool-result" &&
    parts.find((candidate) => candidate.type === "tool-call" && candidate.callID === part.callID);
  const label = [
    part.title,
    part.callID && `(call ${part.callID})`,
    call && call.body !== "{}" && call.body,
  ]
    .filter(Boolean)
    .join(" ")
    .replace(/[\r\n]/g, " ");
  return `[unit ${id}]\n${label.length > 256 ? `${label.slice(0, 256)}…` : label}:`;
}

function expandCall(source: Source, offset: number) {
  return `${RECALL_TOOL}(${JSON.stringify({ ...source, offset })})`;
}

// A previous tool response can itself contain unit headings and expansion calls.
function evidence(part: RenderedPart, text: string) {
  return part.tool === RECALL_TOOL || /^(?:\[unit |(?:Expand|Earlier|Later): )/m.test(text)
    ? `> ${text.replaceAll("\n", "\n> ")}`
    : text;
}

// Offsets always address the redacted, bounded part, never the raw payload.
function before(body: string, at: number, chars: number, lines: number) {
  const prefix = body
    .slice(Math.max(0, at - chars), at)
    .split("\n")
    .slice(-lines)
    .join("\n");
  const start = at - prefix.length;
  return /[\uDC00-\uDFFF]/.test(body.charAt(start)) ? start + 1 : start;
}

function after(body: string, at: number, chars: number, lines: number) {
  const suffix = body
    .slice(at, at + chars)
    .split("\n")
    .slice(0, lines)
    .join("\n");
  const end = at + suffix.length;
  return /[\uD800-\uDBFF]/.test(body.charAt(end - 1)) ? end - 1 : end;
}

export function expandPart(
  transcript: IndexedTranscript,
  facts: RowFactIndex,
  id: string,
  source: Source,
  offset: number,
): string {
  const entries = unitEntries(transcript).get(id) ?? [];
  const parts = entries.flatMap((entry) => renderParts(entry, facts, RECALL));
  const part = parts[source.part - 1];
  if (!part || offset >= part.body.length || /[\uDC00-\uDFFF]/.test(part.body.charAt(offset)))
    return "Part or offset unavailable in the current transcript.";
  const { body } = part;
  const end = after(body, offset, PAGE.chars, PAGE.lines);
  const blocks = [heading(source.range, part, parts), evidence(part, body.slice(offset, end))];
  if (offset)
    blocks.push(`Earlier: ${expandCall(source, before(body, offset, PAGE.chars, PAGE.lines))}`);
  if (end < body.length) blocks.push(`Later: ${expandCall(source, end)}`);
  return blocks.join("\n");
}

function passages(part: RenderedPart, pattern: RegExp) {
  const { body } = part;
  const reasoning = part.type === "reasoning";
  const searchable = reasoning ? body.slice(0, SEARCH_REASONING) : body;
  const context = reasoning ? RECALL.reasoningChars : 360;
  const windows: { at: number; finish: number; boundary: number }[] = [];
  for (const match of searchable.matchAll(pattern)) {
    const at = match.index;
    const finish = at + match[0].length;
    const previous = windows.at(-1);
    // Keep the first match's grouping boundary fixed, but include context after the last.
    if (previous && finish <= previous.boundary) {
      previous.finish = finish;
      continue;
    }
    windows.push({ at, finish, boundary: after(body, finish, context, 5) });
    if (windows.length > HITS + 1) windows.shift();
  }
  return windows.reverse().map(({ at, finish }) => ({
    at,
    start: before(body, at, context, 5),
    end: after(body, finish, context, 5),
  }));
}

export function searchParts(
  transcript: IndexedTranscript | undefined,
  facts: RowFactIndex,
  query: string,
  history: readonly string[],
): string {
  // Leave room for context on an expansion page, even for a multi-line literal.
  if (query.length > PAGE.chars - LEAD.chars || query.split("\n").length > PAGE.lines - LEAD.lines)
    return "Query too long for a passage. Search for a shorter substring.";
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const originals: string[] = [];
  const echoes: string[] = [];
  let limited = false;
  if (transcript) {
    const groups = unitEntries(transcript);
    const onLimit = () => {
      limited = true;
    };
    search: for (const { id, visibleId } of [...transcript.units].reverse()) {
      const parts = (groups.get(id) ?? []).flatMap((entry) =>
        renderParts(entry, facts, RECALL, onLimit),
      );
      for (let i = parts.length - 1; i >= 0; i--) {
        const part = parts[i];
        if (!part) continue;
        const { body } = part;
        const hits = part.tool === RECALL_TOOL ? echoes : originals;
        if (hits.length > HITS) continue;
        if (part.type === "reasoning" && body.length > SEARCH_REASONING) limited = true;
        for (const { start, end, at } of passages(part, pattern)) {
          const source = { range: visibleId, part: i + 1 };
          const excerpt = `${start ? "… " : ""}${body.slice(start, end)}${end < body.length ? " …" : ""}`;
          hits.push(
            [
              heading(visibleId, part, parts),
              evidence(part, excerpt),
              `Expand: ${expandCall(source, before(body, at, LEAD.chars, LEAD.lines))}`,
            ].join("\n"),
          );
          if (originals.length > HITS) break search;
          if (hits.length > HITS) break;
        }
      }
    }
  }
  // Repeating a query must not replace its sources with copies of our own answers.
  const hits = originals.length ? originals : echoes;
  // Budget the complete response, never a prefix of the matching text.
  for (let count = Math.min(HITS, hits.length); count >= 0; count--) {
    const blocks: string[] = [];
    if (count) {
      const more = count < hits.length ? " (older matches omitted)" : "";
      blocks.push(
        `${count} matching passage${count === 1 ? "" : "s"}, newest first${more}`,
        ...hits.slice(0, count),
      );
    } else if (hits.length) blocks.push("Matching passage exceeds the output limit.");
    else if (!transcript) blocks.push("Current transcript unavailable.");
    else blocks.push("No matching raw history in the current transcript previews.");
    if (originals.length && echoes.length)
      blocks.push("Matches in previous om_recall calls and results omitted.");
    if (limited) blocks.push("Truncated, redacted or unavailable content was not searched.");
    if (history.length) {
      const pointer = history.find((value) => fits([...blocks, value].join("\n\n")));
      if (!pointer && count > 1) continue;
      blocks.push(pointer ?? "Older history pointer exceeds output limits.");
    }
    const result = blocks.join("\n\n");
    if (fits(result)) return result;
  }
  throw new Error("Recall notice exceeds the output limit");
}
