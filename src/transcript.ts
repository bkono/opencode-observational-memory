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

function redactDataUris(text: string): string {
  return text.replace(/\bdata:[^\s"'<>]*,[^\s"'<>]+/gi, "[inline data]");
}

function truncateByTokens(text: string, budget: number): string {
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

function clip(text: string, max: number, suffix: string): string {
  return text.length <= max ? text : `${text.slice(0, max)}… [${suffix}]`;
}

function previewArgs(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    const text = redactDataUris(value);
    return clip(text, 400, `${text.length} chars`);
  }
  if (Array.isArray(value)) {
    return depth > 4
      ? `[array(${value.length})]`
      : value.map((item) => previewArgs(item, depth + 1));
  }
  if (value && typeof value === "object") {
    return depth > 4
      ? "{…}"
      : Object.fromEntries(
          Object.entries(value).map(([key, item]) => [key, previewArgs(item, depth + 1)]),
        );
  }
  return value;
}

function formatToolArguments(args: unknown): string {
  const rendered = JSON.stringify(previewArgs(args));
  return rendered === undefined
    ? "[arguments unavailable]"
    : clip(rendered, 2_000, `${rendered.length} chars`);
}

function resultContent(content: Readonly<z.infer<typeof toolError>["content"]>): string {
  return content
    .map((item) =>
      item.type === "text" ? item.text : `[file ${item.mime} ${item.name ?? "file"}]`,
    )
    .join("\n");
}

function resultBody(result: ToolResult): string {
  if (result.type === "content") return resultContent(result.value);
  if (result.type === "error") {
    const parsed = toolError.safeParse(result.value);
    if (parsed.success) {
      const { error, content } = parsed.data;
      return [`[${error.type}] ${error.message}`, resultContent(content)]
        .filter(Boolean)
        .join("\n");
    }
  }
  return typeof result.value === "string"
    ? result.value
    : (JSON.stringify(result.value, null, 2) ?? "");
}

export function renderTranscript(
  transcript: IndexedTranscript,
  units: readonly Unit[],
  facts: RowFactIndex,
  timeZone: string,
): string {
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
  const selected = new Set(units.map(({ id }) => id));
  const out: string[] = [];
  let lastDate: string | undefined;
  let lastTime: string | undefined;
  function line(title: string, body: string, at: number | undefined, alwaysTime = false) {
    if (!body.trim()) return;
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
      `${redactDataUris(title)}${time && (alwaysTime || time !== lastTime) ? ` (${time})` : ""}: ${redactDataUris(body)}`,
    );
    lastTime = time;
  }

  for (const entry of transcript.entries) {
    if (entry.kind === "passthrough" || !selected.has(entry.owner.id)) continue;
    const { owner } = entry;
    const fact = facts.get(owner.visibleId);
    const at = fact?.kind === "system" ? undefined : fact?.createdAt;
    const toolTime = fact?.kind === "assistant" ? (fact.completedAt ?? at) : at;
    if (entry.kind === "head") {
      const marker = transcript.unitsById.get(owner.id)?.marker;
      if (marker) out.push(marker);
    }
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
    const parts = entry.kind === "head" ? owner.message.content : entry.message.content;
    for (const part of parts) {
      switch (part.type) {
        case "text":
          if (injected?.type === "shell")
            line(title, truncateByTokens(redactDataUris(part.text), 5_000), at, true);
          else line(title, part.text, at);
          break;
        case "reasoning":
          line("Reasoning", clip(redactDataUris(part.text), 2_000, "truncated"), at);
          break;
        case "media":
          line(
            title,
            `[media ${part.media.mediaType ?? "unknown"} ${part.filename ?? "file"}]`,
            at,
          );
          break;
        case "compaction":
          line(
            "Checkpoint",
            part.encrypted !== undefined ? "[provider checkpoint]" : (part.text ?? ""),
            at,
          );
          break;
        case "tool-call":
          line(`Tool Call ${part.name}`, formatToolArguments(part.input), toolTime, true);
          break;
        case "tool-result": {
          const error = part.result.type === "error";
          const body = redactDataUris(resultBody(part.result));
          line(
            `${error ? "Tool Error" : "Tool Result"} ${part.name}`,
            truncateByTokens(
              body.trim() ? body : error ? "[tool failed]" : "[empty result]",
              5_000,
            ),
            toolTime,
            true,
          );
          break;
        }
      }
    }
  }
  return out.join("\n");
}
