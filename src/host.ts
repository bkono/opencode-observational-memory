import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { z } from "zod";
import type { Checkpoint, Row } from "./history.ts";
import type { ForkBoundary } from "./records.ts";
import { resolveAutoActivationTTL } from "./upstream/activation-ttl.ts";

export type SessionID = SessionContext["sessionID"];
export type ModelRef = SessionContext["model"];
export interface ForkInfo {
  readonly source: SessionID;
  readonly boundary: ForkBoundary;
}
type SessionRow = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number];
type InjectedType = "synthetic" | "skill" | "shell" | "location-switched";

const GOAL_RPC = {
  id: "opencode.goal",
  methods: {
    get: {
      input: z.object({ sessionID: z.string() }),
      output: z.object({ objective: z.string(), status: z.string() }).nullable(),
    },
  },
  events: {},
};

export interface RunningChild {
  readonly id: string;
  readonly agent?: string;
  readonly title?: string;
}

interface UserFact {
  readonly createdAt: number;
  readonly goal: boolean;
}

export type RowFact =
  | { readonly kind: "system"; readonly type: string; readonly createdAt: number }
  | ({ readonly kind: "request" } & UserFact)
  | ({ readonly kind: "injected"; readonly type: InjectedType; readonly label?: string } & UserFact)
  | ({
      readonly kind: "injected";
      readonly type: "compaction";
      readonly checkpoint?: Checkpoint;
      readonly label?: string;
    } & UserFact)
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
  owns(sessionID: SessionID, from?: { directory: string; workspaceID?: string }): Promise<boolean>;
  directoryOf(sessionID: SessionID): Promise<string>;
  forkOf(sessionID: SessionID): Promise<ForkInfo | undefined>;
  hasTool(name: string): Promise<boolean>;
  cacheTtlMs(model: ModelRef): Promise<number | undefined>;
  inputWindow(model: ModelRef, sessionID: SessionID): Promise<number | undefined>;
  activeGoal(sessionID: SessionID): Promise<string | undefined>;
  runningChildren(sessionID: SessionID): Promise<readonly RunningChild[]>;
}

export function isSessionID(id: string): id is SessionID {
  return id.startsWith("ses");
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
      return {
        kind: "injected",
        type,
        label:
          (type === "synthetic" ? row.description : type === "skill" ? row.name : undefined) ||
          source,
        ...user,
      };
    case "compaction":
      return {
        kind: "injected",
        type,
        ...user,
        checkpoint:
          row.status === "completed"
            ? {
                status: row.status,
                native: row.native?.messages !== undefined,
                preparation:
                  typeof metadata?.omPreparation === "string" ? metadata.omPreparation : undefined,
                keepID: typeof metadata?.keepID === "string" ? metadata.keepID : undefined,
              }
            : { status: row.status, reason: row.reason },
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
      return { kind: "system", type, createdAt: time.created };
  }
}

export function historyRow(id: string, fact: RowFact): Row {
  const type = "type" in fact ? fact.type : fact.kind === "request" ? "user" : fact.kind;
  return {
    id,
    type,
    created: fact.createdAt,
    checkpoint: "checkpoint" in fact ? fact.checkpoint : undefined,
  };
}

export function historyRows(facts: ReadonlyMap<string, RowFact>): Row[] {
  return [...facts].map(([id, fact]) => historyRow(id, fact));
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
  session: Pick<Plugin.Context["session"], "context" | "get" | "list">;
  model: Pick<Plugin.Context["model"], "list">;
  location?: Plugin.Context["location"];
  tool?: Pick<Plugin.Context["tool"], "list">;
  rpc?: Plugin.Context["rpc"];
}): ContextHost {
  const goal = ctx.rpc?.(GOAL_RPC);
  async function lookup(ref: ModelRef) {
    const { data } = await ctx.model.list({ types: ["chat"] });
    return data.find(({ id, providerID }) => id === ref.id && providerID === ref.providerID);
  }
  function inputWindow(limit: NonNullable<Awaited<ReturnType<typeof lookup>>>["limit"]) {
    const { input, context } = limit;
    return (input && context ? Math.min(input, context) : input || context) || Infinity;
  }
  return {
    parentOf: async (sessionID) => (await ctx.session.get({ sessionID })).parentID ?? undefined,
    titleOf: async (sessionID) => (await ctx.session.get({ sessionID })).title ?? undefined,
    directoryOf: async (sessionID) => (await ctx.session.get({ sessionID })).location.directory,
    rows: async (sessionID) =>
      new Map((await ctx.session.context({ sessionID })).map((row) => [row.id, rowFact(row)])),
    async activeGoal(sessionID) {
      const result = await goal?.get({ sessionID });
      if (result?.status === "active") return result.objective;
    },
    async runningChildren(sessionID) {
      const children: RunningChild[] = [];
      let cursor: Awaited<ReturnType<typeof ctx.session.list>>["cursor"]["next"];
      do {
        const page = await ctx.session.list(cursor ? { cursor } : { parentID: sessionID });
        for (const { id, agent, title, time } of page.data) {
          if (time.busy !== undefined && time.busy > (time.idle ?? 0))
            children.push({ id, agent, title });
        }
        cursor = page.cursor.next;
      } while (cursor);
      return children;
    },
    async owns(sessionID, from) {
      if (
        !ctx.location ||
        !from ||
        from.directory !== ctx.location.directory ||
        from.workspaceID !== ctx.location.workspaceID
      )
        return false;
      const { location } = await ctx.session.get({ sessionID });
      return ctx.location.directory === location.directory;
    },
    async forkOf(sessionID) {
      const { fork } = await ctx.session.get({ sessionID });
      if (fork && isSessionID(fork.sessionID)) {
        return { source: fork.sessionID, boundary: fork.boundary };
      }
    },
    async hasTool(name) {
      return (await ctx.tool?.list())?.some(({ id }) => id === name) ?? false;
    },
    cacheTtlMs: async (ref) => {
      const model = await lookup(ref);
      return (
        parseTtl(model?.settings?.cache?.ttl) ??
        resolveAutoActivationTTL({ provider: ref.providerID, modelId: ref.id })
      );
    },
    async inputWindow(ref, sessionID) {
      const [selected, { data }] = await Promise.all([
        ctx.session.get({ sessionID }),
        ctx.model.list({ types: ["chat"] }),
      ]);
      const window = Math.min(
        ...data
          .filter(
            ({ providerID, id }) =>
              (providerID === ref.providerID && id === ref.id) ||
              (providerID === selected.model?.providerID && id === selected.model.id),
          )
          .map(({ limit }) => inputWindow(limit)),
      );
      return Number.isFinite(window) ? window : undefined;
    },
  };
}
