import { estimateTokenCount } from "tokenx";
import { z } from "zod";
import type { Unit } from "./engine/index.ts";
import type { IndexedTranscript, RequestMessage, RowFactIndex } from "./units.ts";

type Part = RequestMessage["content"][number];
type ToolResult = Extract<Part, { type: "tool-result" }>["result"];
const filePart = z.object({
  type: z.literal("file"),
  mime: z.string(),
  name: z.string().optional(),
});
const textPart = z.object({ type: z.literal("text"), text: z.string() });
const toolError = z.object({
  error: z.object({ type: z.string(), message: z.string() }),
  content: z.array(z.discriminatedUnion("type", [filePart, textPart])).default([]),
});

export function redactDataUris(text: string, onLimit?: () => void): string {
  const redacted = text.replace(/\bdata:[^\s"'<>]*,[^\s"'<>]+/gi, "[inline data]");
  if (redacted !== text) onLimit?.();
  return redacted;
}

export function truncateByTokens(text: string, budget: number): string {
  const total = estimateTokenCount(text);
  if (total <= budget) return text;
  let low = 0;
  let high = Math.min(text.length, budget * 8);
  let best = "";
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const visible = text.slice(0, mid);
    const candidate = `${visible}\n… [truncated ~${total - estimateTokenCount(visible)} tokens]`;
    if (estimateTokenCount(candidate) <= budget) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function clip(text: string, max: number, suffix: string, onLimit?: () => void): string {
  if (text.length <= max) return text;
  onLimit?.();
  return `${text.slice(0, max)}… [${suffix}]`;
}

const ARGUMENT_CHARS = 400;
const ARGUMENTS_CHARS = 2_000;
// A top-level `prompt` is a brief the assistant wrote for another agent or model. A patch or a
// file write can be read back from disk. A brief exists nowhere else, so the observer sees it on
// its own line with its own budget, where no other argument can crowd it out.
const BRIEF_CHARS = 6_000;

function previewString(value: string, max: number, onLimit?: () => void): string {
  const text = redactDataUris(value, onLimit);
  return clip(text, max, `${text.length} chars`, onLimit);
}

function previewArgs(value: unknown, onLimit?: () => void, depth = 0): unknown {
  if (typeof value === "string") return previewString(value, ARGUMENT_CHARS, onLimit);
  if (value && typeof value === "object" && depth > 4) {
    onLimit?.();
    return Array.isArray(value) ? `[array(${value.length})]` : "{…}";
  }
  if (Array.isArray(value)) {
    return value.map((item) => previewArgs(item, onLimit, depth + 1));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, previewArgs(item, onLimit, depth + 1)]),
    );
  }
  return value;
}

function splitBrief(args: unknown): { readonly rest: unknown; readonly brief?: string } {
  if (!args || typeof args !== "object" || Array.isArray(args)) return { rest: args };
  const { prompt, ...rest } = args as Record<string, unknown>;
  return typeof prompt === "string" ? { rest, brief: prompt } : { rest: args };
}

function formatToolArguments(args: unknown, onLimit?: () => void): string {
  const rendered = JSON.stringify(previewArgs(args, onLimit));
  return rendered === undefined
    ? "[arguments unavailable]"
    : clip(rendered, ARGUMENTS_CHARS, `${rendered.length} chars`, onLimit);
}

function resultContent(
  content: Readonly<z.infer<typeof toolError>["content"]>,
  onLimit?: () => void,
): string {
  return content
    .map((item) => {
      if (item.type === "text") return item.text;
      onLimit?.();
      return `[file ${item.mime} ${item.name ?? "file"}]`;
    })
    .join("\n");
}

export function resultBody(result: ToolResult, onLimit?: () => void): string {
  if (result.type === "content") return resultContent(result.value, onLimit);
  if (result.type === "error") {
    const parsed = toolError.safeParse(result.value);
    if (parsed.success) {
      const { error, content } = parsed.data;
      return [`[${error.type}] ${error.message}`, resultContent(content, onLimit)]
        .filter(Boolean)
        .join("\n");
    }
  }
  return typeof result.value === "string"
    ? result.value
    : (JSON.stringify(result.value, null, 2) ?? "");
}

export interface TranscriptCaps {
  readonly toolResultTokens: number;
  readonly reasoningChars: number;
}

const OBSERVER_CAPS: TranscriptCaps = { toolResultTokens: 5_000, reasoningChars: 2_000 };
type Entry = IndexedTranscript["entries"][number];
type OwnedEntry = Exclude<Entry, { kind: "passthrough" }>;

export interface RenderedPart {
  readonly title: string;
  readonly body: string;
  readonly type: Part["type"];
  readonly callID?: string;
  readonly tool?: string;
  readonly at?: number;
  readonly alwaysTime: boolean;
}

// Keep source boundaries until the final join. Newlines in a result are data, not speaker changes.
export function renderParts(
  entry: OwnedEntry,
  facts: RowFactIndex,
  caps: TranscriptCaps,
  onLimit?: () => void,
): RenderedPart[] {
  const { owner } = entry;
  const fact = facts.get(owner.visibleId);
  const at = fact?.kind === "system" ? undefined : fact?.createdAt;
  const toolTime = fact?.kind === "assistant" ? (fact.completedAt ?? at) : at;
  const injected = fact?.kind === "injected" ? fact : undefined;
  const title =
    owner.role === "assistant"
      ? "Assistant"
      : injected?.type === "shell"
        ? "User Shell"
        : injected?.type === "compaction"
          ? "Checkpoint"
          : injected
            ? `Host ${injected.type}${injected.label ? `: ${injected.label}` : ""}`
            : "User";
  function bounded(text: string) {
    const preview = truncateByTokens(text, caps.toolResultTokens);
    if (preview !== text) onLimit?.();
    return preview;
  }
  const out: RenderedPart[] = [];
  const parts = entry.kind === "head" ? owner.message.content : entry.message.content;
  for (const part of parts) {
    const line = (label: string, body: string, time = at, alwaysTime = false) => {
      if (!body.trim()) return;
      out.push({
        title: redactDataUris(label),
        body: redactDataUris(body, onLimit),
        type: part.type,
        tool: part.type === "tool-call" || part.type === "tool-result" ? part.name : undefined,
        callID:
          part.type === "tool-call" || part.type === "tool-result"
            ? redactDataUris(part.id)
            : undefined,
        at: time,
        alwaysTime,
      });
    };
    switch (part.type) {
      case "text":
        if (injected?.type === "shell")
          line(title, bounded(redactDataUris(part.text, onLimit)), at, true);
        else line(title, part.text);
        break;
      case "reasoning":
        if (part.encrypted !== undefined) onLimit?.();
        line(
          "Reasoning",
          clip(redactDataUris(part.text, onLimit), caps.reasoningChars, "truncated", onLimit),
        );
        break;
      case "media":
        onLimit?.();
        line(title, `[media ${part.media.mediaType ?? "unknown"} ${part.filename ?? "file"}]`);
        break;
      case "compaction":
        if (part.encrypted !== undefined) onLimit?.();
        line(
          "Checkpoint",
          part.encrypted !== undefined ? "[provider checkpoint]" : (part.text ?? ""),
        );
        break;
      case "tool-call": {
        const { rest, brief } = splitBrief(part.input);
        line(`Tool Call ${part.name}`, formatToolArguments(rest, onLimit), toolTime, true);
        if (brief !== undefined)
          line(
            `Tool Call ${part.name} prompt`,
            previewString(brief, BRIEF_CHARS, onLimit),
            toolTime,
          );
        break;
      }
      case "tool-result": {
        const error = part.result.type === "error";
        const body = redactDataUris(resultBody(part.result, onLimit), onLimit);
        line(
          `${error ? "Tool Error" : "Tool Result"} ${part.name}`,
          bounded(body.trim() ? body : error ? "[tool failed]" : "[empty result]"),
          toolTime,
          true,
        );
        break;
      }
    }
  }
  return out;
}

function transcriptRenderer(
  unitsById: IndexedTranscript["unitsById"],
  facts: RowFactIndex,
  timeZone: string,
  caps: TranscriptCaps,
) {
  const date = new Intl.DateTimeFormat("en-US", {
    timeZone,
    day: "numeric",
    month: "short",
    year: "numeric",
  });
  const clock = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  return (entries: Iterable<OwnedEntry>): string => {
    const out: string[] = [];
    let lastDate: string | undefined;
    let lastTime: string | undefined;
    for (const entry of entries) {
      if (entry.kind === "head") {
        const marker = unitsById.get(entry.owner.id)?.marker;
        if (marker) out.push(marker);
      }
      for (const { title, body, at, alwaysTime } of renderParts(entry, facts, caps)) {
        let time: string | undefined;
        if (at !== undefined) {
          const day = date.format(at).replace(",", "");
          if (day !== lastDate) {
            out.push(`${day}:`);
            lastDate = day;
            lastTime = undefined;
          }
          time = clock.format(at);
        }
        out.push(
          `${title}${time && (alwaysTime || time !== lastTime) ? ` (${time})` : ""}: ${body}`,
        );
        lastTime = time;
      }
    }
    return out.join("\n");
  };
}

export function renderTranscript(
  transcript: IndexedTranscript,
  units: readonly Unit[],
  facts: RowFactIndex,
  timeZone: string,
  caps = OBSERVER_CAPS,
): string {
  const selected = new Set(units.map(({ id }) => id));
  return transcriptRenderer(
    transcript.unitsById,
    facts,
    timeZone,
    caps,
  )(
    transcript.entries.filter(
      (entry): entry is OwnedEntry => entry.kind !== "passthrough" && selected.has(entry.owner.id),
    ),
  );
}

export function renderBoundedTranscript(
  transcript: IndexedTranscript,
  units: readonly Unit[],
  facts: RowFactIndex,
  timeZone: string,
  budget: number,
): string {
  const text = renderTranscript(transcript, units, facts, timeZone);
  if (estimateTokenCount(text) <= budget) return text;
  const render = unitRenderer(transcript, facts, timeZone, OBSERVER_CAPS);
  const perUnit = Math.floor(budget / units.length) - 2;
  return truncateByTokens(
    units.map(({ id }) => truncateByTokens(render(id), perUnit)).join("\n\n"),
    budget,
  );
}

export function unitEntries(transcript: IndexedTranscript) {
  const groups = new Map<string, OwnedEntry[]>();
  for (const entry of transcript.entries) {
    if (entry.kind === "passthrough") continue;
    const group = groups.get(entry.owner.id);
    if (group) group.push(entry);
    else groups.set(entry.owner.id, [entry]);
  }
  return groups;
}

export function unitRenderer(
  transcript: IndexedTranscript,
  facts: RowFactIndex,
  timeZone: string,
  caps: TranscriptCaps,
): (id: string) => string {
  const groups = unitEntries(transcript);
  const render = transcriptRenderer(transcript.unitsById, facts, timeZone, caps);
  const memo = new Map<string, string>();
  return (id) => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const value = render(groups.get(id) ?? []);
    memo.set(id, value);
    return value;
  };
}
