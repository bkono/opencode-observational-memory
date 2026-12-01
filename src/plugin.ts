import type { Plugin } from "@opencode/plugin";
import type {
  SessionCompaction,
  SessionContext,
  SessionGenerate,
} from "@opencode/plugin/promise/session";
import type { CompactionFallback } from "./compaction.ts";
import type { Backoff, BackoffKind } from "./engine/index.ts";
import { type ContextHost, hostFrom, isSessionID, type SessionID } from "./host.ts";
import { type Attempt, chainFrom, ModelChain, watchModels } from "./models.ts";
import { createObserver } from "./observer.ts";
import { timeFormats } from "./projection.ts";
import {
  attachRecall,
  HISTORY_READ_TOOL,
  RECALL_TOOL,
  RECALL_UNAVAILABLE,
  recall,
} from "./recall.ts";
import { createReflector } from "./reflector.ts";
import { type FailureStage, Session, type SessionDeps } from "./session.ts";

const CODE_MODE_TOOL = "execute";

type AttemptStatus = Omit<Attempt, "message">;
type ModelsStatus = ReturnType<ModelChain["status"]>;

interface ModelError {
  readonly kind: FailureStage;
  readonly code: (typeof FAILURE_CODE)[FailureStage];
  readonly at: number;
  readonly attempts: readonly AttemptStatus[];
  readonly reason?: CompactionFallback;
}

interface Failover {
  readonly at: number;
  readonly kind: BackoffKind;
  readonly servedBy: string;
  readonly attempts: readonly AttemptStatus[];
}

interface StatusBoard {
  readonly models: ModelsStatus;
  readonly lastFailover?: Failover;
  readonly lastError?: ModelError;
  readonly backoff: Backoff;
  readonly readOnly?: ReturnType<Session["readOnlyReason"]>;
}

const FAILURE_CODE = {
  gate: "PARENT_LOOKUP_FAILED",
  context: "CONTEXT_SHAPING_FAILED",
  compaction: "COMPACTION_PREPARATION_FAILED",
  revert: "REWIND_FAILED",
  fork: "FORK_SEED_FAILED",
  buffer: "OBSERVER_CALL_FAILED",
  block: "OBSERVER_CALL_FAILED",
  reflect: "REFLECTOR_CALL_FAILED",
} as const satisfies Record<FailureStage, string>;

type Trace = (
  entry: { sessionID: SessionID } & (
    | { lane: "primary" | "child" }
    | ({ event: "chain" } & ModelsStatus)
    | ({ event: "failover" } & Failover)
    | ({ event: "model-error" } & ModelError)
    | { event: "rewind"; to: string; source: "history" | "event" }
    | ({ event: "fork" } & Parameters<SessionDeps["forked"]>[1])
    | { event: "cleanup"; drained: true }
    | { event: "recall"; bytes: number }
    | Parameters<SessionDeps["traced"]>[1]
  ),
) => void;

interface ContextOptions
  extends Omit<
    SessionDeps,
    "time" | "clock" | "fail" | "served" | "rewound" | "forked" | "forkSource" | "traced"
  > {
  readonly timeZone?: string;
  readonly clock?: () => number;
  readonly trace?: Trace;
  readonly models?: () => ModelsStatus;
}

function summaries(attempts: readonly Attempt[]): AttemptStatus[] {
  return attempts.map(({ message: _message, ...fields }) => fields);
}

export function createContext(options: ContextOptions) {
  const clock = options.clock ?? Date.now;
  const childLookups = new Map<SessionID, Promise<boolean>>();
  const sessions = new Map<SessionID, Session>();
  const errors = new Map<SessionID, ModelError>();
  const failovers = new Map<SessionID, Failover>();
  const tracedChains = new Map<SessionID, string>();
  let disposed = false;
  let cleanup: Promise<void> | undefined;
  const emit: Trace = (entry) => {
    try {
      options.trace?.(entry);
    } catch {
      process.stderr.write("[opencode-om] trace write failed\n");
    }
  };
  const deps: SessionDeps = {
    ...options,
    time: timeFormats(options.timeZone),
    clock,
    fail(sessionID, kind, { attempts = [], reason } = {}) {
      const code = FAILURE_CODE[kind];
      const failure = { kind, code, at: clock(), attempts: summaries(attempts), reason };
      errors.set(sessionID, failure);
      emit({ event: "model-error", sessionID, ...failure });
      process.stderr.write(`[opencode-om] ${kind}: ${code}\n`);
    },
    served(sessionID, kind, { model, attempts }) {
      if (!attempts.length) {
        failovers.delete(sessionID);
        return;
      }
      const failover = { at: clock(), kind, servedBy: model, attempts: summaries(attempts) };
      failovers.set(sessionID, failover);
      emit({ event: "failover", sessionID, ...failover });
    },
    rewound(sessionID, to, source) {
      emit({ event: "rewind", sessionID, to, source });
    },
    forked(sessionID, counts) {
      emit({ event: "fork", sessionID, ...counts });
    },
    forkSource: (sessionID) => sessionFor(sessionID).readForFork(),
    traced: (sessionID, entry) => emit({ sessionID, ...entry }),
  };

  function childOf(sessionID: SessionID): Promise<boolean> {
    const cached = childLookups.get(sessionID);
    if (cached) return cached;
    const lookup = options.host.parentOf(sessionID).then(
      (parent) => parent !== undefined,
      (error: unknown) => {
        childLookups.delete(sessionID);
        throw error;
      },
    );
    childLookups.set(sessionID, lookup);
    return lookup;
  }

  function sessionFor(sessionID: SessionID): Session {
    const cached = sessions.get(sessionID);
    if (cached) return cached;
    const session = new Session(sessionID, deps);
    sessions.set(sessionID, session);
    return session;
  }

  return {
    async context(event: SessionContext): Promise<void> {
      if (disposed) return;
      const { sessionID } = event;
      let stage: FailureStage = "gate";
      try {
        const child = await childOf(sessionID);
        if (disposed) return;
        if (child) {
          emit({ sessionID, lane: "child" });
          if (Object.hasOwn(event.tools, RECALL_TOOL)) delete event.tools[RECALL_TOOL];
          return;
        }
        stage = "context";
        const session = sessionFor(sessionID);
        const input = event.messages;
        const access = Object.hasOwn(event.tools, HISTORY_READ_TOOL)
          ? "direct"
          : Object.hasOwn(event.tools, CODE_MODE_TOOL)
            ? "code"
            : undefined;
        const { messages: output, markEmitted } = await session.shape(input, event.model, access);
        if (disposed) return;
        if (options.trace && options.models) {
          const models = options.models();
          const signature = JSON.stringify(models);
          if (tracedChains.get(sessionID) !== signature) {
            tracedChains.set(sessionID, signature);
            emit({ event: "chain", sessionID, ...models });
          }
        }
        emit({ sessionID, lane: "primary" });
        if (input.length !== output.length || input.some((message, i) => message !== output[i])) {
          event.messages = output;
        }
        markEmitted();
      } catch {
        deps.fail(sessionID, stage);
      }
    },
    async compaction(event: SessionCompaction): Promise<void> {
      if (disposed) return;
      const { sessionID } = event;
      try {
        if ((await childOf(sessionID)) || disposed) return;
        const result = await sessionFor(sessionID).prepareCompaction(
          event.messages,
          event.model,
          event.result !== undefined,
        );
        if (!disposed && result) event.result = result;
      } catch {
        deps.fail(sessionID, "compaction");
      }
    },
    async generate(event: SessionGenerate): Promise<void> {
      if (disposed) return;
      const { sessionID } = event;
      let stage: FailureStage = "gate";
      try {
        const child = await childOf(sessionID);
        if (disposed) return;
        if (child) {
          delete event.tools[RECALL_TOOL];
          return;
        }
        stage = "context";
        const shaped = await sessionFor(sessionID).shapeGenerate(event.messages, event.model);
        if (!disposed) event.messages = shaped;
      } catch {
        deps.fail(sessionID, stage);
      }
    },
    async compactionFailed(
      sessionID: SessionID,
      inputID?: string,
      location?: Parameters<ContextHost["owns"]>[1],
    ): Promise<void> {
      const session = sessions.get(sessionID);
      if (!session || disposed) return;
      try {
        if ((await options.host.owns(sessionID, location)) && !disposed)
          await session.abortCompaction(inputID);
      } catch {
        deps.fail(sessionID, "compaction");
      }
    },
    async revert(
      sessionID: SessionID,
      to: string,
      location?: Parameters<ContextHost["owns"]>[1],
    ): Promise<void> {
      if (disposed) return;
      try {
        if (
          !(await options.host.owns(sessionID, location)) ||
          (await childOf(sessionID)) ||
          disposed
        )
          return;
        await sessionFor(sessionID).onRevert(to);
      } catch {
        deps.fail(sessionID, "revert");
      }
    },
    async fork(sessionID: SessionID): Promise<void> {
      if (disposed) return;
      try {
        if ((await childOf(sessionID)) || disposed) return;
        await sessionFor(sessionID).fork();
      } catch {
        deps.fail(sessionID, "fork");
      }
    },
    async recall(sessionID: SessionID, input: unknown): Promise<string> {
      if (disposed) return RECALL_UNAVAILABLE;
      let child: boolean;
      try {
        child = await childOf(sessionID);
      } catch {
        return RECALL_UNAVAILABLE;
      }
      if (child) throw new Error("Observational Memory recall is unavailable in subagents.");
      if (disposed) return RECALL_UNAVAILABLE;
      try {
        const src = await sessionFor(sessionID).recallSource();
        const registered = await options.host.hasTool(HISTORY_READ_TOOL).catch(() => false);
        if (disposed) return RECALL_UNAVAILABLE;
        const access = registered
          ? (src.access ?? (src.transcript ? undefined : "code"))
          : undefined;
        const content = recall({ ...src, access }, input);
        emit({ event: "recall", sessionID, bytes: Buffer.byteLength(content) });
        return content;
      } catch {
        return RECALL_UNAVAILABLE;
      }
    },
    status(sessionID: SessionID): StatusBoard {
      return {
        models: options.models?.() ?? { chain: [], available: [], reason: undefined },
        lastFailover: failovers.get(sessionID),
        lastError: errors.get(sessionID),
        backoff: sessions.get(sessionID)?.modelBackoff() ?? {},
        readOnly: sessions.get(sessionID)?.readOnlyReason(),
      };
    },
    lastFailure(sessionID: SessionID) {
      const failure = errors.get(sessionID);
      if (failure)
        return { stage: failure.kind, code: failure.code, at: failure.at, reason: failure.reason };
    },
    dispose() {
      if (cleanup) return cleanup;
      disposed = true;
      for (const session of sessions.values()) session.dispose();
      cleanup = Promise.all(
        [...sessions].map(async ([sessionID, session]) => {
          await session.drain();
          emit({ event: "cleanup", sessionID, drained: true });
        }),
      ).then(() => {});
      sessions.clear();
      childLookups.clear();
      errors.clear();
      failovers.clear();
      tracedChains.clear();
      return cleanup;
    },
  };
}

export async function attachContext(
  ctx: Pick<Plugin.Context, "session" | "model"> &
    Partial<Pick<Plugin.Context, "location" | "tool">>,
  options: Omit<ContextOptions, "host">,
) {
  const om = createContext({ ...options, host: hostFrom(ctx) });
  if (ctx.tool) await attachRecall(ctx.tool, om.recall);
  await ctx.session.hook("context", om.context);
  await ctx.session.hook("compaction", om.compaction);
  await ctx.session.hook("generate", om.generate);
  await ctx.session.hook("fork", ({ sessionID }) => om.fork(sessionID));
  return om;
}

export async function attachProductionContext(
  ctx: Pick<
    Plugin.Context,
    "session" | "model" | "experimental" | "event" | "options" | "location" | "tool"
  >,
  options: Pick<ContextOptions, "store" | "timeZone" | "trace">,
) {
  const chain = new ModelChain({
    chain: chainFrom(ctx.options.model),
    list: async () => (await ctx.model.list({ types: ["chat"] })).data,
    generate: (request, opts) => ctx.experimental.generate.text(request, opts),
  });
  const events = new AbortController();
  void watchModels(ctx.event, chain, events.signal).catch(() => {
    if (!events.signal.aborted)
      process.stderr.write("[opencode-om] model catalog events stopped\n");
  });
  try {
    await chain.refresh();
    const om = await attachContext(ctx, {
      ...options,
      observer: createObserver(chain),
      reflector: createReflector(chain),
      models: () => chain.status(),
    });
    void watchReverts(ctx.event, om.revert, events.signal).catch(() => {
      if (!events.signal.aborted) process.stderr.write("[opencode-om] revert events stopped\n");
    });
    void watchFailedCompactions(ctx.event, om.compactionFailed, events.signal).catch(() => {
      if (!events.signal.aborted)
        process.stderr.write("[opencode-om] compaction failure events stopped\n");
    });
    return {
      status: om.status,
      dispose() {
        events.abort();
        return om.dispose();
      },
    };
  } catch (error) {
    events.abort();
    throw error;
  }
}

async function watchFailedCompactions(
  event: Plugin.Context["event"],
  failed: ReturnType<typeof createContext>["compactionFailed"],
  signal: AbortSignal,
): Promise<void> {
  for await (const { data, location } of event.subscribe({
    types: ["session.compaction.failed"],
    signal,
  })) {
    if (signal.aborted) return;
    if (isSessionID(data.sessionID)) await failed(data.sessionID, data.inputID, location);
  }
}

async function watchReverts(
  event: Plugin.Context["event"],
  revert: ReturnType<typeof createContext>["revert"],
  signal: AbortSignal,
): Promise<void> {
  for await (const { data, location } of event.subscribe({
    types: ["session.revert.committed"],
    signal,
  })) {
    if (signal.aborted) return;
    if (isSessionID(data.sessionID)) await revert(data.sessionID, data.to, location);
  }
}
