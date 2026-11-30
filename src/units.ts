import { createHash } from "node:crypto";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { getEncoding } from "js-tiktoken";
import { applyReadRule, type Unit } from "./engine/index.ts";
import type { RowFact } from "./host.ts";
import { formatTemporalGap } from "./upstream/date-utils.ts";

export type RequestMessage = SessionContext["messages"][number];
type ToolMessage = Extract<RequestMessage, { role: "tool" }>;
type HeadMessage = Extract<RequestMessage, { role: Unit["role"] }>;
type Part = RequestMessage["content"][number];

interface Head {
  readonly id: string;
}

interface UserHead extends Head {
  readonly role: "user";
  readonly message: Extract<HeadMessage, { role: "user" }>;
}

interface AssistantHead extends Head {
  readonly role: "assistant";
  readonly message: Extract<HeadMessage, { role: "assistant" }>;
  readonly tools: ToolMessage[];
  readonly toolCallIds: Set<string>;
  readonly toolResultIds: Set<string>;
}

type UnitHead = UserHead | AssistantHead;

type TranscriptEntry =
  | { readonly kind: "head"; readonly owner: UnitHead }
  | { readonly kind: "tool-result"; readonly owner: AssistantHead; readonly message: ToolMessage }
  | { readonly kind: "passthrough"; readonly message: Exclude<RequestMessage, ToolMessage> };

interface Tape {
  readonly entries: readonly TranscriptEntry[];
  readonly heads: ReadonlyMap<string, UnitHead>;
}

export type RowFactIndex = ReadonlyMap<string, RowFact>;
export type UnitTokenMemo = Map<string, { readonly revision: string; readonly tokens: number }>;

interface IndexedUnit extends Unit {
  readonly marker?: string;
}

export interface IndexedTranscript {
  readonly entries: Tape["entries"];
  readonly units: readonly IndexedUnit[];
  readonly unitsById: ReadonlyMap<string, IndexedUnit>;
  readonly lastAssistant?: Extract<RowFact, { kind: "assistant" }>;
}

export function transcriptTape(messages: readonly RequestMessage[]): Tape {
  const entries: TranscriptEntry[] = [];
  const heads = new Map<string, UnitHead>();
  let assistant: AssistantHead | undefined;
  for (const message of messages) {
    if (message.role === "tool") {
      if (
        !assistant ||
        message.content.length === 0 ||
        !message.content.every((part) => assistant?.toolCallIds.has(part.id))
      ) {
        throw new Error("Unowned tool result in the context request");
      }
      assistant.tools.push(message);
      for (const part of message.content) assistant.toolResultIds.add(part.id);
      entries.push({ kind: "tool-result", owner: assistant, message });
    } else if (message.role === "system" || !message.id) {
      entries.push({ kind: "passthrough", message });
    } else {
      const { id } = message;
      if (heads.has(id)) throw new Error("Duplicate unit in the context request");
      let head: UnitHead;
      if (message.role === "assistant") {
        const toolCallIds = new Set<string>();
        const toolResultIds = new Set<string>();
        for (const part of message.content) {
          if (part.type === "tool-call") toolCallIds.add(part.id);
          if (part.type === "tool-result") toolResultIds.add(part.id);
        }
        head = { id, role: "assistant", message, tools: [], toolCallIds, toolResultIds };
        assistant = head;
      } else {
        head = { id, role: "user", message };
        assistant = undefined;
      }
      heads.set(id, head);
      entries.push({ kind: "head", owner: head });
    }
  }
  return { entries, heads };
}

export async function refreshRowFacts(
  tape: Tape,
  facts: RowFactIndex,
  load: () => Promise<ReadonlyMap<string, RowFact>>,
): Promise<RowFactIndex> {
  const unseen = [...tape.heads.keys()].filter((id) => !facts.has(id));
  if (unseen.length === 0) return facts;
  const rows = await load();
  const next = new Map(facts);
  for (const id of unseen) {
    const fact = rows.get(id);
    if (fact) next.set(id, fact);
  }
  return next;
}

const encoder = getEncoding("o200k_base");
const MEDIA_TOKENS = 256;
const TOKEN_RUN_CAP = 256;
const TOKEN_RUN_SPLIT = new RegExp(`\\S{${TOKEN_RUN_CAP}}(?=\\S)`, "gu");

function countTextTokens(text: string): number {
  let start = 0;
  let tokens = 0;
  let counts: Map<string, number> | undefined;
  for (const match of text.matchAll(TOKEN_RUN_SPLIT)) {
    const end = match.index + match[0].length;
    const segment = text.slice(start, end);
    counts ??= new Map();
    let count = counts.get(segment);
    if (count === undefined) {
      count = encoder.encode(segment, [], []).length;
      counts.set(segment, count);
    }
    tokens += count;
    start = end;
  }
  const tail = text.slice(start);
  return tokens + (counts?.get(tail) ?? encoder.encode(tail, [], []).length);
}

function valueText(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "");
}

function countPart(part: Part): number {
  switch (part.type) {
    case "text":
    case "reasoning":
      return countTextTokens(part.text);
    case "tool-call":
      return countTextTokens(part.name) + countTextTokens(valueText(part.input));
    case "tool-result":
      if (part.result.type === "content") {
        return part.result.value.reduce(
          (count, item) =>
            count + (item.type === "text" ? countTextTokens(item.text) : MEDIA_TOKENS),
          0,
        );
      }
      return countTextTokens(valueText(part.result.value));
    case "media":
      return MEDIA_TOKENS;
    case "compaction":
      return part.text ? countTextTokens(part.text) : 0;
    case "effort":
      return 0;
  }
}

function countUnit(head: UnitHead): number {
  let tokens = 0;
  for (const part of head.message.content) tokens += countPart(part);
  if (head.role === "assistant") {
    for (const message of head.tools) {
      for (const part of message.content) tokens += countPart(part);
    }
  }
  return tokens;
}

export function unitRevision(head: UnitHead): string {
  return createHash("sha256")
    .update(JSON.stringify(head.message.content))
    .update(JSON.stringify(head.role === "assistant" ? head.tools.map((tool) => tool.content) : []))
    .digest("hex");
}

function memoizedTokens(head: UnitHead, revision: string, memo: UnitTokenMemo): number {
  const cached = memo.get(head.id);
  if (cached?.revision === revision) return cached.tokens;
  const tokens = countUnit(head);
  memo.set(head.id, { revision, tokens });
  return tokens;
}

export function indexTranscript(
  tape: Tape,
  facts: RowFactIndex,
  timestamp: Intl.DateTimeFormat,
  emittedMarkers: ReadonlyMap<string, string | undefined>,
  counts: { readonly observedUnitIds: ReadonlySet<string>; readonly memo: UnitTokenMemo },
): IndexedTranscript {
  let lastAssistant: IndexedTranscript["lastAssistant"];
  let previousEnd: number | undefined;
  const inputs = [];
  for (const head of tape.heads.values()) {
    const fact = facts.get(head.id);
    const role = head.role;
    const createdAt = fact && "createdAt" in fact ? fact.createdAt : undefined;
    const injected = fact?.kind === "injected";
    const assistant = fact?.kind === "assistant" ? fact : undefined;
    const observed = counts.observedUnitIds.has(head.id);
    const revision = unitRevision(head);
    if (observed) counts.memo.delete(head.id);
    if (role === "assistant") lastAssistant = assistant;
    const gap =
      role === "user" && !injected && createdAt !== undefined && previousEnd !== undefined
        ? formatTemporalGap(createdAt - previousEnd)
        : null;
    previousEnd = assistant?.completedAt ?? createdAt;
    inputs.push({
      id: head.id,
      revision,
      role,
      tokens: observed ? 0 : memoizedTokens(head, revision, counts.memo),
      observable: true,
      toolCallIds: head.role === "assistant" ? [...head.toolCallIds] : [],
      toolResultIds: head.role === "assistant" ? [...head.toolResultIds] : [],
      injected,
      failed: assistant?.failed ?? false,
      goal: role === "user" && (fact?.kind === "request" || injected) && fact.goal,
      marker: emittedMarkers.has(head.id)
        ? emittedMarkers.get(head.id)
        : gap && createdAt !== undefined
          ? `${gap} — ${timestamp.format(createdAt)}`
          : undefined,
    });
  }
  const units = applyReadRule(inputs);
  return {
    entries: tape.entries,
    units,
    unitsById: new Map(units.map((u) => [u.id, u])),
    lastAssistant,
  };
}

function partText(part: Part): string {
  switch (part.type) {
    case "text":
    case "reasoning":
      return part.text;
    case "tool-call":
      return `${part.name} ${valueText(part.input)}`;
    case "tool-result":
      return part.result.type === "content"
        ? part.result.value
            .map((item) =>
              item.type === "text" ? item.text : `[${item.mime} ${item.name ?? "file"}]`,
            )
            .join("\n")
        : valueText(part.result.value);
    case "media":
      return `[${part.media.mediaType ?? "media"} ${part.filename ?? "file"}]`;
    case "compaction":
      return part.text ?? "";
    case "effort":
      return "";
  }
}

export function observationText(transcript: IndexedTranscript, units: readonly Unit[]): string {
  const selected = new Set(units.map((unit) => unit.id));
  const lines: string[] = [];
  for (const entry of transcript.entries) {
    if (entry.kind === "passthrough" || !selected.has(entry.owner.id)) continue;
    if (entry.kind === "head") {
      const unit = transcript.unitsById.get(entry.owner.id);
      if (unit?.marker) lines.push(`<system-reminder>${unit.marker}</system-reminder>`);
      lines.push(
        `${unit?.injected ? "injected" : entry.owner.role}: ${entry.owner.message.content.map(partText).join("\n")}`,
      );
    } else {
      lines.push(`tool: ${entry.message.content.map(partText).join("\n")}`);
    }
  }
  return lines.join("\n");
}

export function userMessage(...texts: readonly [string, ...string[]]): RequestMessage {
  return { role: "user", content: texts.map((text) => ({ type: "text" as const, text })) };
}
