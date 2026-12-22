import { estimateTokenCount } from "tokenx";
import { type RenderedPart, renderParts, unitEntries } from "./transcript.ts";
import type { IndexedTranscript, RowFactIndex } from "./units.ts";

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
  return `om_recall(${JSON.stringify({ ...source, offset })})`;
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
  const blocks = [heading(source.range, part, parts), body.slice(offset, end)];
  if (offset)
    blocks.push(`Earlier: ${expandCall(source, before(body, offset, PAGE.chars, PAGE.lines))}`);
  if (end < body.length) blocks.push(`Later: ${expandCall(source, end)}`);
  return blocks.join("\n");
}

function passages(part: RenderedPart, pattern: RegExp) {
  const { body } = part;
  const reasoning = part.type === "reasoning";
  const searchable = reasoning ? body.slice(0, SEARCH_REASONING) : body;
  const windows: { start: number; end: number; at: number }[] = [];
  for (const match of searchable.matchAll(pattern)) {
    const at = match.index;
    const finish = at + match[0].length;
    if (finish <= (windows.at(-1)?.end ?? 0)) continue;
    const context = reasoning ? RECALL.reasoningChars : 360;
    windows.push({
      at,
      start: before(body, at, context, 5),
      end: after(body, finish, context, 5),
    });
    if (windows.length > HITS + 1) windows.shift();
  }
  return windows.reverse();
}

export function searchParts(
  transcript: IndexedTranscript | undefined,
  facts: RowFactIndex,
  query: string,
  history: string,
): string {
  // Leave room for context on an expansion page, even for a multi-line literal.
  if (query.length > PAGE.chars - LEAD.chars || query.split("\n").length > PAGE.lines - LEAD.lines)
    return "Query too long for a passage. Search for a shorter substring.";
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const hits: string[] = [];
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
        if (part.type === "reasoning" && body.length > SEARCH_REASONING) limited = true;
        for (const { start, end, at } of passages(part, pattern)) {
          const source = { range: visibleId, part: i + 1 };
          const excerpt = `${start ? "… " : ""}${body.slice(start, end)}${end < body.length ? " …" : ""}`;
          hits.push(
            [
              heading(visibleId, part, parts),
              excerpt,
              `Expand: ${expandCall(source, before(body, at, LEAD.chars, LEAD.lines))}`,
            ].join("\n"),
          );
          if (hits.length > HITS) break search;
        }
      }
    }
  }
  // Budget the complete response, never a prefix of the matching text.
  for (let count = Math.min(HITS, hits.length); count >= 0; count--) {
    const blocks = [];
    if (count) {
      const more = count < hits.length ? " (older matches omitted)" : "";
      blocks.push(
        `${count} matching passage${count === 1 ? "" : "s"}, newest first${more}`,
        ...hits.slice(0, count),
      );
    } else if (hits.length) blocks.push("Matching passage exceeds the output limit.");
    else if (!transcript) blocks.push("Current transcript unavailable.");
    else blocks.push("No matching raw history in the current transcript previews.");
    if (limited) blocks.push("Truncated, redacted or unavailable content was not searched.");
    if (history)
      blocks.push(
        fits([...blocks, history].join("\n\n"))
          ? history
          : "Older history pointer omitted due to output limits.",
      );
    const result = blocks.join("\n\n");
    if (fits(result)) return result;
  }
  throw new Error("Recall notice exceeds the output limit");
}
