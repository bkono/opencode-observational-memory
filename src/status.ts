import { z } from "zod";
import type { Backoff, BackoffKind } from "./engine/backoff.ts";
import type { Attempt } from "./models.ts";
import type { FailureStage } from "./session.ts";

export const STATUS_VERSION = 1;
const RECENT_LIMIT = 12;
const backoffKinds = ["buffer", "block", "reflect"] as const satisfies readonly BackoffKind[];
const backoffKind = z.enum(backoffKinds);
const backoffSchema = z.partialRecord(
  backoffKind,
  z.object({ until: z.number(), ms: z.number() }),
) satisfies z.ZodType<Backoff>;
const failureStage = z.enum([
  ...backoffKinds,
  "gate",
  "context",
  "revert",
  "fork",
  "compaction",
] satisfies readonly (FailureStage | "compaction")[]);
const attemptStatus = z.object({
  model: z.string(),
  kind: z.enum(["transient", "permanent", "timeout", "unusable"]),
  tag: z.string().optional(),
  reason: z.string().optional(),
  status: z.number().optional(),
}) satisfies z.ZodType<Omit<Attempt, "message">>;
const eventSchema = z.object({
  kind: z.string(),
  at: z.number(),
  ms: z.number().optional(),
  detail: z.string().optional(),
});

export type OmEvent = z.infer<typeof eventSchema>;

export const statusSchema = z.object({
  v: z.literal(STATUS_VERSION),
  sessionID: z.string(),
  at: z.number(),
  pendingTokens: z.number().nullable(),
  unbufferedTokens: z.number().nullable(),
  bufferedChunks: z.number(),
  threshold: z.number(),
  blockAfter: z.number(),
  memoryTokens: z.number(),
  reflectionTokens: z.number(),
  paused: z
    .object({
      kind: z.enum(["disabled", "unsupported-host", "no-model", "read-only"]),
      reason: z.string(),
    })
    .optional(),
  work: z.object({
    observing: z.enum(["buffer", "wait", "block"]).optional(),
    observingTokens: z.number().optional(),
    reflecting: z.enum(["buffer", "block"]).optional(),
    compacting: z.boolean().optional(),
  }),
  lastFailure: z
    .object({
      stage: failureStage,
      code: z.string(),
      at: z.number(),
      attempts: z.array(attemptStatus).readonly(),
      reason: z.string().optional(),
    })
    .optional(),
  lastFallback: z
    .object({
      kind: backoffKind,
      servedBy: z.string(),
      at: z.number(),
      attempts: z.array(attemptStatus).readonly(),
    })
    .optional(),
  backoff: backoffSchema,
  models: z.object({
    chain: z.array(z.string()).readonly(),
    available: z.array(z.string()).readonly(),
    reason: z.string().optional(),
  }),
  cacheTtlMs: z.number().optional(),
  recent: z.array(eventSchema).readonly(),
  line: z.string(),
});

export type OmStatus = z.infer<typeof statusSchema>;
type StatusFacts = Omit<OmStatus, "line">;

export function formatK(tokens: number): string {
  return tokens < 1_000 ? `${tokens}` : `${(tokens / 1_000).toFixed(1)}k`;
}

function formatCount(tokens: number | null): string {
  return tokens === null ? "–" : formatK(tokens);
}

function workSegments({ observing, observingTokens, reflecting, compacting }: OmStatus["work"]) {
  if (observing === "wait") return ["⏳ waiting for buffered observation"];
  if (observing === "block") {
    return [`⏳ observing${observingTokens === undefined ? "" : ` ${formatK(observingTokens)}`}`];
  }
  if (reflecting === "block") return ["⏳ reflecting"];
  const segments = [];
  if (observing === "buffer") segments.push("observing…");
  if (reflecting === "buffer") segments.push("reflecting…");
  if (compacting) segments.push("compacting…");
  return segments;
}

export function formatFooter(status: StatusFacts): string {
  const segments = [
    `OM ${formatCount(status.pendingTokens)}/${formatK(status.threshold)}`,
    `mem ${formatK(status.memoryTokens)}/${formatK(status.reflectionTokens)}`,
  ];
  if (status.paused) segments.push(`paused · ${status.paused.reason}`);
  else segments.push(...workSegments(status.work));
  if (status.lastFailure) segments.push("⚠ last OM call failed (/om)");
  else if (status.lastFallback) segments.push("⚠ OM call retried or fell back (/om)");
  return segments.join(" · ");
}

function formatTime(at: number): string {
  return new Date(at).toLocaleTimeString("en-US", { hour12: false });
}

function attemptLines(attempts: readonly z.infer<typeof attemptStatus>[]): string[] {
  return attempts.map(
    ({ model, kind, reason }) => `    ${model} · ${kind}${reason ? ` · ${reason}` : ""}`,
  );
}

export function formatReport(status: OmStatus): string {
  const { paused, work, models, lastFailure, lastFallback, cacheTtlMs, backoff } = status;
  const lines = ["Observational memory"];
  if (paused) lines.push(`  off: ${paused.reason}`);
  lines.push(
    `  models: ${models.chain.join(" → ") || "none"}`,
    `  available: ${models.available.join(" → ") || models.reason || "none"}`,
    `  messages: ${formatCount(status.pendingTokens)} pending / ${formatK(status.threshold)} threshold / ${formatK(status.blockAfter)} block`,
    `  unbuffered: ${formatCount(status.unbufferedTokens)} · buffered chunks: ${status.bufferedChunks}`,
    `  memory: ${formatK(status.memoryTokens)} obs / ${formatK(status.reflectionTokens)} reflection threshold`,
    `  cache TTL for activation: ${cacheTtlMs === undefined ? "unknown" : `${Math.round(cacheTtlMs / 60_000)}m`}`,
  );
  const workLine = workSegments(work).join(" · ");
  if (!paused && workLine) lines.push(`  work: ${workLine}`);
  if (lastFailure) {
    lines.push(
      `  last error: ${lastFailure.stage} · ${lastFailure.code} · ${formatTime(lastFailure.at)}${lastFailure.reason ? ` · ${lastFailure.reason}` : ""}`,
      ...attemptLines(lastFailure.attempts),
    );
  }
  if (lastFallback) {
    lines.push(
      `  last fallback: ${lastFallback.kind} · ${lastFallback.servedBy} · ${formatTime(lastFallback.at)}`,
      ...attemptLines(lastFallback.attempts),
    );
  }
  for (const kind of backoffKinds) {
    const entry = backoff[kind];
    if (entry) lines.push(`  backoff ${kind}: ${entry.ms}ms · until ${formatTime(entry.until)}`);
  }
  if (status.recent.length > 0) {
    lines.push("  recent:");
    for (const { kind, at, ms, detail } of status.recent.slice(-RECENT_LIMIT)) {
      lines.push(
        `    ${formatTime(at)} ${kind}${ms === undefined ? "" : ` ${ms}ms`}${detail ? ` · ${detail}` : ""}`,
      );
    }
  }
  return lines.join("\n");
}

export function parseOmArgs(raw?: string): "status" | "observations" {
  return raw?.trim() === "observations" ? "observations" : "status";
}
