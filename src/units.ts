import { createHash, type Hash } from "node:crypto";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { estimateTokenCount } from "tokenx";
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

const MEDIA_TOKENS = 256;

function valueText(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "");
}

function resultText(value: unknown): string {
  if (typeof value === "string") return value;
  return (
    JSON.stringify(
      value,
      (key, item: unknown) =>
        key === "encryptedContent" && typeof item === "string" && item.length > 256
          ? `[stripped encryptedContent: ${item.length} characters]`
          : item,
      2,
    ) ?? ""
  );
}

// Ports @mastra/memory's TokenCounter, pinned by src/test/fixtures/mastra-token-counts.json.
// Mastra Code's thresholds are its tokenx estimates, and exact BPE is superlinear on long pre-tokens.
function countUnit(head: UnitHead): number {
  const parts =
    head.role === "assistant" && head.tools.length > 0
      ? [...head.message.content, ...head.tools.flatMap(({ content }) => content)]
      : head.message.content;
  let payload = estimateTokenCount(head.role);
  let extra = 0;
  let jsonAdjustments = 0;
  for (const part of parts) {
    switch (part.type) {
      case "text":
        payload += estimateTokenCount(part.text);
        break;
      case "tool-call":
        payload += estimateTokenCount(part.name);
        if (part.input !== undefined) {
          payload += estimateTokenCount(valueText(part.input));
          if (typeof part.input !== "string") jsonAdjustments++;
        }
        break;
      case "tool-result": {
        const { type, value } = part.result;
        extra++;
        if (type === "error") {
          const text = value == null ? "" : resultText(value);
          payload += estimateTokenCount(text.trim() ? text : "Tool execution failed");
        } else if (type === "content" && value.some((item) => item.type !== "text")) {
          for (const item of value) {
            payload += item.type === "text" ? estimateTokenCount(item.text) : MEDIA_TOKENS;
          }
          jsonAdjustments++;
        } else if (value === undefined || (typeof value === "string" && !value.trim())) {
          payload += estimateTokenCount("[empty result]");
        } else {
          payload += estimateTokenCount(resultText(value));
          if (typeof value !== "string") jsonAdjustments++;
        }
        break;
      }
      case "media":
        payload += MEDIA_TOKENS;
        break;
      case "compaction":
        payload += estimateTokenCount(part.text ?? "");
        break;
      case "reasoning":
        break;
    }
  }
  return Math.round(payload + 3.8 * (1 + extra) - 12 * jsonAdjustments);
}

const REVISION_SAMPLE = 64 * 1_024;

function hashRevision(hash: Hash, value: unknown): void {
  if (typeof value === "string" || value instanceof Uint8Array) {
    hash.update(`${typeof value === "string" ? "s" : "b"}${value.length}:`);
    const update = (start: number, end?: number) => {
      if (typeof value === "string") hash.update(value.slice(start, end), "utf16le");
      else hash.update(value.subarray(start, end));
    };
    if (value.length <= 4 * REVISION_SAMPLE) {
      update(0);
    } else {
      // Hashing whole multi-MiB fields breaks the hook's 50 ms budget; with the length prefix,
      // only a same-length edit between windows goes unseen.
      const middle = Math.floor((value.length - REVISION_SAMPLE) / 2);
      update(0, REVISION_SAMPLE);
      update(middle, middle + REVISION_SAMPLE);
      update(-REVISION_SAMPLE);
    }
  } else if (Array.isArray(value)) {
    hash.update("[");
    for (const item of value) hashRevision(hash, item);
    hash.update("]");
  } else if (value !== null && typeof value === "object") {
    hash.update("{");
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      hashRevision(hash, key);
      hashRevision(hash, item);
    }
    hash.update("}");
  } else {
    hash.update(`${JSON.stringify(value) ?? "null"};`);
  }
}

export function unitRevision(head: UnitHead): string {
  const hash = createHash("sha256");
  const { role, content, providerMetadata } = head.message;
  hashRevision(hash, { role, content, providerMetadata });
  if (head.role === "assistant") {
    for (const { role, content } of head.tools) hashRevision(hash, { role, content });
  }
  return hash.digest("hex");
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
    const revision = observed ? undefined : unitRevision(head);
    if (observed) counts.memo.delete(head.id);
    if (role === "assistant") lastAssistant = assistant;
    const gap =
      role === "user" && !injected && createdAt !== undefined && previousEnd !== undefined
        ? formatTemporalGap(createdAt - previousEnd)
        : null;
    previousEnd = assistant?.completedAt ?? createdAt;
    inputs.push({
      id: head.id,
      ...(revision === undefined ? {} : { revision }),
      role,
      tokens: revision === undefined ? 0 : memoizedTokens(head, revision, counts.memo),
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
