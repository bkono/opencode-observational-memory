import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { hostFrom, type SessionID } from "./host.ts";
import { timeFormats } from "./projection.ts";
import { type FailureStage, Session, type SessionDeps } from "./session.ts";

interface Failure {
  readonly stage: FailureStage;
  readonly code: (typeof FAILURE_CODE)[FailureStage];
  readonly at: number;
}

const FAILURE_CODE = {
  gate: "PARENT_LOOKUP_FAILED",
  context: "CONTEXT_SHAPING_FAILED",
  buffer: "OBSERVER_CALL_FAILED",
  block: "OBSERVER_CALL_FAILED",
  reflect: "REFLECTOR_CALL_FAILED",
} as const satisfies Record<FailureStage, string>;

type Trace = (entry: { sessionID: SessionID; lane: "primary" | "child" }) => void;

interface ContextOptions extends Omit<SessionDeps, "time" | "clock" | "fail"> {
  readonly timeZone?: string;
  readonly clock?: () => number;
  readonly trace?: Trace;
}

export function createContext(options: ContextOptions) {
  const clock = options.clock ?? Date.now;
  const childLookups = new Map<SessionID, Promise<boolean>>();
  const sessions = new Map<SessionID, Session>();
  const failures = new Map<SessionID, Failure>();
  let disposed = false;
  const deps: SessionDeps = {
    ...options,
    time: timeFormats(options.timeZone),
    clock,
    fail(sessionID, stage) {
      const code = FAILURE_CODE[stage];
      failures.set(sessionID, { stage, code, at: Date.now() });
      process.stderr.write(`[opencode-om] ${stage}: ${code}\n`);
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
          options.trace?.({ sessionID, lane: "child" });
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
        options.trace?.({ sessionID, lane: "primary" });
        if (input.length !== output.length || input.some((message, i) => message !== output[i])) {
          event.messages = output;
        }
        markEmitted();
      } catch {
        deps.fail(sessionID, stage);
      }
    },
    lastFailure: (sessionID: SessionID): Failure | undefined => failures.get(sessionID),
    dispose() {
      disposed = true;
      for (const session of sessions.values()) session.dispose();
      sessions.clear();
      childLookups.clear();
      failures.clear();
    },
  };
}

export async function attachContext(
  ctx: Pick<Plugin.Context, "session" | "model">,
  options: Omit<ContextOptions, "host">,
): Promise<Plugin.Cleanup> {
  const om = createContext({ ...options, host: hostFrom(ctx) });
  await ctx.session.hook("context", om.context);
  return om.dispose;
}
