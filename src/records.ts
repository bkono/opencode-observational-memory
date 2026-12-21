import { z } from "zod";

export const RECORD_VERSION = 1;
export type Json = z.infer<ReturnType<typeof z.json>>;

export type IndexEntry = readonly [canonId: string, rowType: string, created: number];
const indexEntry = z.tuple([z.string(), z.string(), z.number()]).readonly();
const aliases = z.array(z.tuple([z.string(), z.string()]).readonly()).readonly();
const ids = z.array(z.string()).readonly();

export const recordHeader = z.object({ v: z.int(), seq: z.int().min(0) });
const envelope = recordHeader.extend({
  v: z.literal(RECORD_VERSION),
  seq: z.int().min(0).max(9_999_999_999),
  at: z.number(),
  anchor: z.string().optional(),
  seen: z.array(indexEntry).readonly(),
});
export type Envelope = z.infer<typeof envelope>;

const observations = {
  observations: z.string(),
  observationTokens: z.number(),
};
export const todoList = z
  .array(
    z.object({
      content: z.string(),
      status: z.enum(["pending", "in_progress", "completed", "cancelled"]),
    }),
  )
  .readonly();
const hostSnapshot = z.object({
  asOf: z.iso.datetime(),
  goal: z.string().optional(),
  todos: todoList.optional(),
  /** B73: skill text whose raw load left model input, oldest load first. */
  skills: z
    .array(z.object({ id: z.string(), text: z.string() }))
    .readonly()
    .optional(),
  /** B73: skills dropped to keep `skills` within budget. Their text is gone until reloaded. */
  agedSkills: z.array(z.string()).readonly().optional(),
});
export type HostStateSnapshot = z.infer<typeof hostSnapshot>;

const chunk = envelope.extend({
  kind: z.literal("chunk"),
  id: z.string(),
  range: z.string(),
  messageTokens: z.number(),
  unitIds: ids,
  model: z.string().optional(),
  title: z.string().optional(),
  ...observations,
});
export type ChunkRecord = z.infer<typeof chunk>;

const reflection = envelope.extend({
  kind: z.literal("reflection"),
  id: z.string(),
  foldedChunkIds: ids,
  exempt: ids,
  model: z.string().optional(),
  level: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(),
  hostState: hostSnapshot.optional(),
  ...observations,
});
export type ReflectionRecord = z.infer<typeof reflection>;

const preparation = envelope.extend({
  kind: z.literal("preparation"),
  id: z.string(),
  keep: z.string(),
  keepID: z.string(),
  chunkIds: ids,
  checkpoint: z.string().optional(),
  base: z.string().optional(),
  mode: z.enum(["text", "native"]),
  kept: z.array(indexEntry).readonly(),
  hostState: hostSnapshot.optional(),
});
export type PreparationRecord = z.infer<typeof preparation>;

const data = z.discriminatedUnion("kind", [
  chunk,
  reflection,
  preparation,
  envelope.extend({ kind: z.literal("discard"), chunkIds: ids }),
  envelope.extend({ kind: z.literal("day"), hostState: hostSnapshot.optional() }),
  envelope.extend({
    kind: z.literal("activation"),
    chunkIds: ids,
    exempt: ids,
    trigger: z.enum(["threshold", "ttl", "provider_change", "block", "compaction"]),
    preparation: z.string().optional(),
    hostState: hostSnapshot.optional(),
  }),
]);

const rewind = envelope.extend({
  kind: z.literal("rewind"),
  to: z.string(),
  source: z.enum(["history", "event"]),
});

const forkBoundary = z.object({ type: z.enum(["before", "through"]), messageID: z.string() });
export type ForkBoundary = z.infer<typeof forkBoundary>;

const fork = envelope.extend({
  kind: z.literal("fork"),
  seq: z.literal(0),
  from: z.string(),
  boundary: forkBoundary,
  aliases,
  ancestry: z.array(z.object({ sessionID: z.string(), aliases })).readonly(),
  records: z.array(z.json()).readonly(),
});
type ForkRecord = z.infer<typeof fork>;
export type ForkData = Omit<ForkRecord, keyof Envelope | "kind">;

type UnknownRecord = Envelope & { kind: "unknown"; value: Json };
export type DataRecord = z.infer<typeof data> | UnknownRecord;
export type OmRecord = DataRecord | z.infer<typeof rewind> | ForkRecord;

const known = new Set(["chunk", "reflection", "activation", "discard", "preparation", "day"]);
const kindHeader = envelope.extend({ kind: z.string() });

export function parseRecord(value: unknown): OmRecord | undefined {
  const item = kindHeader.safeParse(value);
  if (!item.success) return;
  const { kind, ...base } = item.data;
  if (kind === "fork") return fork.safeParse(value).data;
  if (kind === "rewind") return rewind.safeParse(value).data;
  if (known.has(kind)) return data.safeParse(value).data;
  const json = z.json().safeParse(value);
  if (json.success) return { ...base, kind: "unknown", value: json.data };
}

export function recordJson(record: OmRecord): Json {
  return record.kind === "unknown" ? record.value : JSON.parse(JSON.stringify(record));
}
