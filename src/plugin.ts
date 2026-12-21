import type { Plugin } from "@opencode/plugin";
import type {
  SessionCompaction,
  SessionContext,
  SessionGenerate,
} from "@opencode/plugin/promise/session";
import { estimateTokenCount } from "tokenx";
import { type ActivationConfig, parseActivationConfig } from "./activation-config.ts";
import type { CompactionFallback } from "./compaction.ts";
import { type BackoffKind, THRESHOLDS } from "./engine/index.ts";
import { type ContextHost, hostFrom, isSessionID, type SessionID } from "./host.ts";
import { parseSkillTokens } from "./host-state.ts";
import { type Attempt, chainFrom, ModelChain, watchModels } from "./models.ts";
import { createObserver } from "./observer.ts";
import { timeFormats } from "./projection.ts";
import {
  attachRecall,
  HISTORY_READ_TOOL,
  RECALL_TOOL,
  RECALL_UNAVAILABLE,
  type RecallAccess,
  recall,
} from "./recall.ts";
import { createReflector } from "./reflector.ts";
import {
  attachStatusOnlyRpc,
  attachStatusRpc,
  type StatusPublisher,
  type StatusSource,
} from "./rpc.ts";
import { type FailureStage, Session, type SessionDeps } from "./session.ts";
import { type OmEvent, type OmStatus, STATUS_VERSION } from "./status.ts";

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

const COMPACTION_REASONS = {
  "native-checkpoint": {
    code: "COMPACTION_NATIVE_CHECKPOINT",
    reason: "The preceding checkpoint uses native replay.",
  },
  "retained-tail-over-cap": {
    code: "COMPACTION_RETAINED_TAIL_OVER_CAP",
    reason: "The retained tail exceeds the model input cap.",
  },
} satisfies Record<CompactionFallback, { code: string; reason: string }>;

type Trace = (
  entry: { sessionID: SessionID } & (
    | { lane: "primary" | "child" | "disabled" }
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
    | "time"
    | "clock"
    | "fail"
    | "served"
    | "succeeded"
    | "changed"
    | "rewound"
    | "forked"
    | "forkSource"
    | "traced"
  > {
  readonly timeZone?: string;
  readonly clock?: () => number;
  readonly trace?: Trace;
  readonly models?: () => ModelsStatus;
  readonly location?: Plugin.Context["location"];
  readonly disabled?: boolean;
  readonly unsupportedHost?: string;
  readonly changed?: SessionDeps["changed"];
  readonly activation?: ActivationConfig;
}

function summaries(attempts: readonly Attempt[]): AttemptStatus[] {
  return attempts.map(({ model, kind, tag, reason, status }) => ({
    model,
    kind,
    ...(tag !== undefined && { tag }),
    ...(reason !== undefined && { reason }),
    ...(status !== undefined && { status }),
  }));
}

export function createContext(options: ContextOptions) {
  const clock = options.clock ?? Date.now;
  const activation = options.activation ?? parseActivationConfig({});
  const childLookups = new Map<SessionID, Promise<boolean>>();
  const sessions = new Map<SessionID, Session>();
  const errors = new Map<SessionID, Map<FailureStage, ModelError>>();
  const failovers = new Map<SessionID, Failover>();
  const tracedChains = new Map<SessionID, string>();
  const recent = new Map<SessionID, OmEvent[]>();
  const updated = new Map<SessionID, number>();
  const lastRequests = new Map<SessionID, { readonly agent: string; readonly enabled: boolean }>();
  const scopes = new Map<SessionID, ReturnType<StatusSource["scope"]>>();
  let disposed = false;
  let cleanup: Promise<void> | undefined;
  const emit: Trace = (entry) => {
    try {
      options.trace?.(entry);
    } catch {
      process.stderr.write("[opencode-om] trace write failed\n");
    }
  };
  function changed(sessionID: SessionID) {
    if (disposed) return;
    updated.set(sessionID, clock());
    options.changed?.(sessionID);
  }

  function note(sessionID: SessionID, kind: string, detail?: string) {
    const entries = recent.get(sessionID) ?? [];
    recent.set(sessionID, [
      ...entries.slice(-11),
      { kind, at: clock(), ...(detail && { detail }) },
    ]);
    changed(sessionID);
  }

  function latestFailure(sessionID: SessionID) {
    return [...(errors.get(sessionID)?.values() ?? [])].at(-1);
  }

  function noteRequest(sessionID: SessionID, agent: string) {
    const policy = activation.resolve(agent);
    const previous = lastRequests.get(sessionID);
    lastRequests.set(sessionID, { agent, enabled: policy.enabled });
    if (
      previous &&
      (previous.enabled !== policy.enabled || (!policy.enabled && previous.agent !== agent))
    )
      changed(sessionID);
    return policy;
  }

  async function sessionAgent(sessionID: SessionID): Promise<string | undefined> {
    return (await options.host.agentOf(sessionID)) ?? lastRequests.get(sessionID)?.agent;
  }

  async function applyOffRequest(
    event: Pick<SessionContext, "sessionID" | "messages" | "model" | "tools">,
    options?: { readonly primary?: { readonly access?: RecallAccess } },
  ): Promise<void> {
    const input = event.messages;
    const { memory, messages: output } = await sessionFor(event.sessionID).shapeDisabled(
      input,
      event.model,
      options?.primary,
    );
    if (disposed) return;
    if (!memory) {
      if (Object.hasOwn(event.tools, RECALL_TOOL)) delete event.tools[RECALL_TOOL];
      return;
    }
    if (input.length !== output.length || input.some((message, i) => message !== output[i]))
      event.messages = output;
  }

  const deps: SessionDeps = {
    ...options,
    time: timeFormats(options.timeZone),
    clock,
    changed(sessionID, event) {
      if (event) note(sessionID, event);
      else changed(sessionID);
    },
    fail(sessionID, kind, { attempts = [], reason } = {}) {
      if (disposed) return;
      const code = FAILURE_CODE[kind];
      const failure = { kind, code, at: clock(), attempts: summaries(attempts), reason };
      const stages = errors.get(sessionID) ?? new Map<FailureStage, ModelError>();
      stages.delete(kind);
      stages.set(kind, failure);
      errors.set(sessionID, stages);
      emit({ event: "model-error", sessionID, ...failure });
      note(sessionID, "error", reason ?? code);
      process.stderr.write(`[opencode-om] ${kind}: ${code}\n`);
    },
    succeeded(sessionID, stage) {
      if (errors.get(sessionID)?.delete(stage)) changed(sessionID);
    },
    served(sessionID, kind, { model, attempts }) {
      if (disposed) return;
      if (!attempts.length) {
        if (failovers.delete(sessionID)) changed(sessionID);
        return;
      }
      const failover = { at: clock(), kind, servedBy: model, attempts: summaries(attempts) };
      failovers.set(sessionID, failover);
      emit({ event: "failover", sessionID, ...failover });
      note(sessionID, "failover", model);
    },
    rewound(sessionID, to, source) {
      emit({ event: "rewind", sessionID, to, source });
      note(sessionID, "rewind", source);
    },
    forked(sessionID, counts) {
      emit({ event: "fork", sessionID, ...counts });
      note(sessionID, "fork");
    },
    forkSource: (sessionID) => sessionFor(sessionID).readForFork(),
    traced(sessionID, entry) {
      emit({ sessionID, ...entry });
      if (
        entry.event === "prepare-start" ||
        entry.event === "prepared" ||
        entry.event === "published"
      )
        note(sessionID, entry.event);
    },
  };

  function childOf(sessionID: SessionID): Promise<boolean> {
    const cached = childLookups.get(sessionID);
    if (cached) return cached;
    const lookup = options.host.parentOf(sessionID).then(
      (parent) => {
        deps.succeeded(sessionID, "gate");
        return parent !== undefined;
      },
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
    updated.set(sessionID, clock());
    return session;
  }

  function requireID(id: string): SessionID {
    if (!isSessionID(id)) throw new Error("Invalid OpenCode session ID");
    return id;
  }

  const statusSource: StatusSource = {
    scope(id) {
      const sessionID = requireID(id);
      const cached = scopes.get(sessionID);
      if (cached) return cached;
      const load = async (): ReturnType<StatusSource["scope"]> => {
        if (!(await options.host.owns(sessionID, options.location)))
          return { kind: "wrong_location", directory: await options.host.directoryOf(sessionID) };
        return { kind: (await childOf(sessionID)) ? "subagent" : "primary" };
      };
      if (options.unsupportedHost) return load();
      const pending = load().catch((error: unknown) => {
        if (scopes.get(sessionID) === pending) scopes.delete(sessionID);
        throw error;
      });
      scopes.set(sessionID, pending);
      return pending;
    },
    async status(id) {
      const sessionID = requireID(id);
      const session = sessionFor(sessionID);
      const agent = await sessionAgent(sessionID);
      const policyPaused =
        !options.disabled && !options.unsupportedHost && !activation.resolve(agent).enabled;
      if (policyPaused && !(await session.hasPublishedMemory())) return null;
      const { readOnly, ...facts } = await session.statusFacts(policyPaused);
      const { chain = [], available = [], reason } = options.models?.() ?? {};
      const models = { chain, available, ...(reason && { reason }) };
      const disabledReason =
        options.unsupportedHost ??
        (options.disabled
          ? "OPENCODE_OM_DISABLE is set."
          : policyPaused
            ? `OM is off for agent ${agent ?? "unknown"}.`
            : undefined);
      const paused: OmStatus["paused"] = disabledReason
        ? { kind: "disabled", reason: disabledReason }
        : reason && available.length === 0
          ? { kind: "no-model", reason }
          : readOnly
            ? {
                kind: "read-only",
                reason:
                  readOnly === "version"
                    ? "A newer OM version wrote this memory."
                    : "Another OM writer changed this memory.",
              }
            : undefined;
      const failure = latestFailure(sessionID);
      const fallback = failure?.reason && COMPACTION_REASONS[failure.reason];
      const lastFallback = failovers.get(sessionID);
      return {
        ...facts,
        v: STATUS_VERSION,
        sessionID,
        at: updated.get(sessionID) ?? 0,
        threshold: session.activationThreshold,
        blockAfter: THRESHOLDS.observationBlockAfter,
        reflectionTokens: THRESHOLDS.reflectionTokens,
        models,
        ...(paused && { paused }),
        ...(failure && {
          lastFailure: {
            stage: failure.kind,
            code: fallback?.code ?? failure.code,
            at: failure.at,
            attempts: failure.attempts,
            ...(failure.kind === "compaction" && {
              reason: fallback?.reason ?? "OM could not prepare a safe checkpoint.",
            }),
          },
        }),
        ...(lastFallback && { lastFallback }),
        recent: recent.get(sessionID) ?? [],
      };
    },
    async observations(id) {
      const sessionID = requireID(id);
      const session = sessionFor(sessionID);
      let off = false;
      if (!options.disabled && !options.unsupportedHost) {
        const agent = await sessionAgent(sessionID);
        if (!activation.resolve(agent).enabled) {
          if (!(await session.hasPublishedMemory())) return null;
          off = true;
        }
      }
      return session.observations(off);
    },
  };

  return {
    ...statusSource,
    modelsChanged() {
      for (const [id, session] of sessions) {
        session.invalidateModelLimits();
        changed(id);
      }
    },
    placementChanged(sessionID: SessionID) {
      scopes.delete(sessionID);
      sessions.get(sessionID)?.invalidateStatus();
    },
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
        const policy = noteRequest(sessionID, event.agent);
        if (!policy.enabled) {
          await applyOffRequest(event, { primary: { access } });
          if (disposed) return;
          emit({ sessionID, lane: "disabled" });
          return;
        }
        const profile = policy.profile;
        const overhead = profile
          ? estimateTokenCount(JSON.stringify([event.system, event.tools])) +
            input.reduce(
              (tokens, message) =>
                message.role !== "tool" && (message.role === "system" || !message.id)
                  ? tokens + estimateTokenCount(JSON.stringify(message.content))
                  : tokens,
              0,
            )
          : 0;
        const { messages: output, markEmitted } = await session.shape(
          input,
          event.model,
          access,
          profile && { agent: event.agent, profile, overhead },
        );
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
        deps.succeeded(sessionID, "context");
      } catch {
        deps.fail(sessionID, stage);
      }
    },
    async compaction(event: SessionCompaction): Promise<void> {
      if (disposed) return;
      const { sessionID } = event;
      try {
        if ((await childOf(sessionID)) || disposed) return;
        if (!activation.resolve(await sessionAgent(sessionID)).enabled) {
          if (!disposed) await sessionFor(sessionID).reconcileDisabledCompaction(event.messages);
          return;
        }
        if (disposed) return;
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
        const session = sessionFor(sessionID);
        const policy = noteRequest(sessionID, event.agent);
        if (!policy.enabled) {
          await applyOffRequest(event);
          return;
        }
        const shaped = await session.shapeGenerate(event.messages, event.model);
        if (!disposed) {
          event.messages = shaped;
          deps.succeeded(sessionID, "context");
        }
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
        deps.succeeded(sessionID, "revert");
      } catch {
        deps.fail(sessionID, "revert");
      }
    },
    async fork(sessionID: SessionID): Promise<void> {
      if (disposed) return;
      try {
        if ((await childOf(sessionID)) || disposed) return;
        await sessionFor(sessionID).fork();
        deps.succeeded(sessionID, "fork");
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
    lastFailure(sessionID: SessionID) {
      const failure = latestFailure(sessionID);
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
      recent.clear();
      updated.clear();
      lastRequests.clear();
      scopes.clear();
      return cleanup;
    },
  };
}

export async function attachContext(
  ctx: Pick<Plugin.Context, "session" | "model"> &
    Partial<Pick<Plugin.Context, "location" | "tool" | "rpc" | "event">>,
  options: Omit<ContextOptions, "host" | "location" | "changed">,
) {
  let publisher: StatusPublisher | undefined;
  let disposeRpc: (() => Promise<void>) | undefined;
  const owner = new AbortController();
  const om = createContext({
    ...options,
    location: ctx.location,
    host: hostFrom(ctx),
    changed: (id) => publisher?.changed(id),
  });
  async function dispose() {
    owner.abort();
    await Promise.all([disposeRpc?.(), om.dispose()]);
  }
  try {
    if (options.unsupportedHost) {
      if (ctx.rpc) disposeRpc = (await attachStatusOnlyRpc(ctx.rpc, om)).dispose;
      return { ...om, dispose };
    }
    if (ctx.rpc) {
      publisher = await attachStatusRpc(ctx.rpc, om);
      disposeRpc = publisher.dispose;
      if (ctx.event)
        void watchPlacement(ctx.event, om.placementChanged, owner.signal).catch(() => {
          if (!owner.signal.aborted)
            process.stderr.write("[opencode-om] placement events stopped\n");
        });
    }
    if (!options.disabled) {
      if (ctx.tool) await attachRecall(ctx.tool, om.recall);
      await ctx.session.hook("context", om.context);
      await ctx.session.hook("compaction", om.compaction);
      await ctx.session.hook("generate", om.generate);
      await ctx.session.hook("fork", ({ sessionID }) => om.fork(sessionID));
    }
    return { ...om, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

async function watchPlacement(
  event: Plugin.Context["event"],
  changed: ReturnType<typeof createContext>["placementChanged"],
  signal: AbortSignal,
): Promise<void> {
  for await (const { data } of event.subscribe({
    types: ["session.moved", "session.deleted"],
    signal,
  })) {
    if (signal.aborted) return;
    if (isSessionID(data.sessionID)) changed(data.sessionID);
  }
}

export async function attachProductionContext(
  ctx: Pick<
    Plugin.Context,
    "session" | "model" | "experimental" | "event" | "options" | "location" | "tool" | "rpc"
  >,
  options: Pick<ContextOptions, "store" | "timeZone" | "trace">,
) {
  const chain = new ModelChain({
    chain: chainFrom(ctx.options.model),
    list: async () => (await ctx.model.list({ types: ["chat"] })).data,
    generate: (request, opts) => ctx.experimental.generate.text(request, opts),
  });
  const events = new AbortController();
  let notifyModelsChanged: (() => void) | undefined;
  void watchModels(ctx.event, chain, events.signal, () => notifyModelsChanged?.()).catch(() => {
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
      activation: parseActivationConfig(ctx.options),
      skillTokens: parseSkillTokens(ctx.options),
    });
    notifyModelsChanged = om.modelsChanged;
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
