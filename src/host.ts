import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { resolveAutoActivationTTL } from "./upstream/activation-ttl.ts";

export type SessionID = SessionContext["sessionID"];
export type ModelRef = SessionContext["model"];
type SessionRow = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number];

export type RowFact =
  | { readonly kind: "system" }
  | {
      readonly kind: "request" | "injected";
      readonly createdAt: number;
      readonly goal: boolean;
    }
  | {
      readonly kind: "assistant";
      readonly createdAt: number;
      readonly completedAt?: number;
      readonly provider: string;
      readonly failed: boolean;
    };

const ROW_UNIT: Readonly<Record<SessionRow["type"], RowFact["kind"]>> = {
  user: "request",
  synthetic: "injected",
  skill: "injected",
  shell: "injected",
  "location-switched": "injected",
  compaction: "injected",
  assistant: "assistant",
  system: "system",
  "model-switched": "system",
  "agent-switched": "system",
  idle: "system",
};

export interface ContextHost {
  parentOf(sessionID: SessionID): Promise<string | undefined>;
  rows(sessionID: SessionID): Promise<ReadonlyMap<string, RowFact>>;
  cacheTtlMs(model: ModelRef): Promise<number | undefined>;
}

function rowFact(row: SessionRow): RowFact {
  const kind = ROW_UNIT[row.type];
  if (kind === "system") return { kind };
  if (kind === "assistant" && row.type === "assistant") {
    return {
      kind,
      createdAt: row.time.created,
      completedAt: row.time.completed,
      provider: row.model.providerID,
      failed: row.error !== undefined || row.finish === undefined,
    };
  }
  if (kind === "request" || kind === "injected") {
    return { kind, createdAt: row.time.created, goal: row.metadata?.source === "goal" };
  }
  throw new Error("Unexpected stored row type");
}

const TTL_UNITS = new Map([
  ["ms", 1],
  ["s", 1_000],
  ["m", 60_000],
  ["h", 3_600_000],
  ["d", 86_400_000],
]);

function parseTtl(value: unknown): number | undefined {
  if (typeof value !== "string") return;
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(value);
  const unit = TTL_UNITS.get(match?.[2] ?? "");
  if (unit === undefined) return;
  return Number(match?.[1]) * unit;
}

export function hostFrom(ctx: Pick<Plugin.Context, "session" | "model">): ContextHost {
  return {
    parentOf: async (sessionID) => (await ctx.session.get({ sessionID })).parentID ?? undefined,
    rows: async (sessionID) =>
      new Map((await ctx.session.context({ sessionID })).map((row) => [row.id, rowFact(row)])),
    cacheTtlMs: async (ref) => {
      const { data } = await ctx.model.list({ types: ["chat"] });
      const model = data.find(
        ({ id, providerID }) => id === ref.id && providerID === ref.providerID,
      );
      return (
        parseTtl(model?.settings?.cache?.ttl) ??
        resolveAutoActivationTTL({ provider: ref.providerID, modelId: ref.id })
      );
    },
  };
}
