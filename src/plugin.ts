import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import type { Backoff, BackoffKind } from "./engine/index.ts";
import { hostFrom, type SessionID } from "./host.ts";
import { type Attempt, chainFrom, ModelChain, watchModels } from "./models.ts";
import { createObserver } from "./observer.ts";
import { timeFormats } from "./projection.ts";
import { createReflector } from "./reflector.ts";
import { type FailureStage, Session, type SessionDeps } from "./session.ts";

type AttemptStatus = Omit<Attempt, "message">;
type ModelsStatus = ReturnType<ModelChain["status"]>;

interface ModelError {
  readonly kind: FailureStage;
  readonly code: (typeof FAILURE_CODE)[FailureStage];
  readonly at: number;
  readonly attempts: readonly AttemptStatus[];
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
  ),
) => void;

interface ContextOptions extends Omit<SessionDeps, "time" | "clock" | "fail" | "served"> {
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
    fail(sessionID, kind, attempts = []) {
      const code = FAILURE_CODE[kind];
      const failure = { kind, code, at: clock(), attempts: summaries(attempts) };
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
  };

  return {
    async context(event: SessionContext): Promise<void> {
      if (disposed) return;
      const { sessionID } = event;
      let stage: FailureStage = "gate";
      try {
        let lookup = childLookups.get(sessionID);
        if (!lookup) {
          lookup = options.host.parentOf(sessionID).then(
            (parent) => parent !== undefined,
            (error: unknown) => {
              childLookups.delete(sessionID);
              throw error;
            },
          );
          childLookups.set(sessionID, lookup);
        }
        const child = await lookup;
        if (disposed) return;
        if (child) {
          emit({ sessionID, lane: "child" });
          if (Object.hasOwn(event.tools, "om_recall")) delete event.tools.om_recall;
          return;
        }
        stage = "context";
        let session = sessions.get(sessionID);
        if (!session) {
          session = new Session(sessionID, deps);
          sessions.set(sessionID, session);
        }
        const input = event.messages;
        const { messages: output, markEmitted } = await session.shape(input, event.model);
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
      if (failure) return { stage: failure.kind, code: failure.code, at: failure.at };
    },
    dispose() {
      disposed = true;
      for (const session of sessions.values()) session.dispose();
      sessions.clear();
      childLookups.clear();
      errors.clear();
      failovers.clear();
      tracedChains.clear();
    },
  };
}

export async function attachContext(
  ctx: Pick<Plugin.Context, "session" | "model">,
  options: Omit<ContextOptions, "host">,
) {
  const om = createContext({ ...options, host: hostFrom(ctx) });
  await ctx.session.hook("context", om.context);
  return om;
}

export async function attachProductionContext(
  ctx: Pick<Plugin.Context, "session" | "model" | "experimental" | "event" | "options">,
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
    return {
      status: om.status,
      dispose() {
        events.abort();
        om.dispose();
      },
    };
  } catch (error) {
    events.abort();
    throw error;
  }
}
