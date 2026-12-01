import { z } from "zod";

const backoffKinds = ["buffer", "block", "reflect"] as const;
const backoffKind = z.enum(backoffKinds);
const attemptStatus = z.object({
  model: z.string(),
  kind: z.enum(["transient", "permanent", "timeout", "unusable"]),
  tag: z.string().optional(),
  reason: z.string().optional(),
  status: z.number().optional(),
});

export const statusV1Schema = z.object({
  v: z.literal(1),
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
      kind: z.enum(["disabled", "no-model", "read-only"]),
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
      stage: z.enum([...backoffKinds, "gate", "context", "revert", "fork", "compaction"]),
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
  backoff: z.partialRecord(backoffKind, z.object({ until: z.number(), ms: z.number() })),
  models: z.object({
    chain: z.array(z.string()).readonly(),
    available: z.array(z.string()).readonly(),
    reason: z.string().optional(),
  }),
  cacheTtlMs: z.number().optional(),
  recent: z
    .array(
      z.object({
        kind: z.string(),
        at: z.number(),
        ms: z.number().optional(),
        detail: z.string().optional(),
      }),
    )
    .readonly(),
  line: z.string(),
});
