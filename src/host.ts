import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { resolveAutoActivationTTL } from "./upstream/activation-ttl.ts";

export type SessionID = SessionContext["sessionID"];
export type ModelRef = SessionContext["model"];
type SessionRow = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number];
type InjectedType = "synthetic" | "skill" | "shell" | "location-switched" | "compaction";

interface UserFact {
  readonly createdAt: number;
  readonly goal: boolean;
}

export type RowFact =
  | { readonly kind: "system" }
  | ({ readonly kind: "request" } & UserFact)
  | ({ readonly kind: "injected"; readonly type: InjectedType; readonly label?: string } & UserFact)
  | {
      readonly kind: "assistant";
      readonly createdAt: number;
      readonly completedAt?: number;
      readonly provider: string;
      readonly failed: boolean;
    };

export interface ContextHost {
  parentOf(sessionID: SessionID): Promise<string | undefined>;
  titleOf(sessionID: SessionID): Promise<string | undefined>;
  rows(sessionID: SessionID): Promise<ReadonlyMap<string, RowFact>>;
  cacheTtlMs(model: ModelRef): Promise<number | undefined>;
}

function rowFact(row: SessionRow): RowFact {
  const { type, time, metadata } = row;
  const source = typeof metadata?.source === "string" ? metadata.source : undefined;
  const user = { createdAt: time.created, goal: source === "goal" };
  switch (type) {
    case "user":
      return { kind: "request", ...user };
    case "synthetic":
    case "skill":
    case "shell":
    case "location-switched":
    case "compaction":
      return {
        kind: "injected",
        type,
        label:
          (type === "synthetic" ? row.description : type === "skill" ? row.name : undefined) ||
          source,
        ...user,
      };
    case "assistant":
      return {
        kind: "assistant",
        createdAt: row.time.created,
        completedAt: row.time.completed,
        provider: row.model.providerID,
        failed: row.error !== undefined || row.finish === undefined,
      };
    case "system":
    case "model-switched":
    case "agent-switched":
    case "idle":
      return { kind: "system" };
  }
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

export function hostFrom(ctx: {
  session: Pick<Plugin.Context["session"], "context" | "get">;
  model: Pick<Plugin.Context["model"], "list">;
}): ContextHost {
  return {
    parentOf: async (sessionID) => (await ctx.session.get({ sessionID })).parentID ?? undefined,
    titleOf: async (sessionID) => (await ctx.session.get({ sessionID })).title ?? undefined,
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
