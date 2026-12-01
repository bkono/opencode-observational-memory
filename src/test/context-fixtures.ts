import { setImmediate } from "node:timers/promises";
import type { SessionCompaction, SessionContext } from "@opencode/plugin/promise/session";
import { type ContextHost, historyRows, type ModelRef, type RowFact } from "../host.ts";
import { createContext } from "../plugin.ts";
import {
  createMemoryStore,
  createStore,
  type MemoryStore,
  type memoryStorage,
  type ObservationText,
} from "../store.ts";
import type { RequestMessage } from "../units.ts";

type ToolResult = Extract<RequestMessage, { role: "tool" }>["content"][number]["result"];

export const SID = "ses_primary" as SessionContext["sessionID"];
export const CHILD = "ses_child" as SessionContext["sessionID"];
export const MINUTE = 60_000;
export const START = Date.UTC(2026, 10, 30, 23, 35);
export const MODEL = {
  providerID: "simulation",
  id: "actor",
} as ModelRef;

export const text = (value: string) => ({ type: "text" as const, text: value });
export const bulk = (tokens: number) => " data".repeat(tokens);

export function rng(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x1_0000_0000;
  };
}

export function requestEvent(messages: RequestMessage[], overrides: Partial<SessionContext> = {}) {
  return {
    sessionID: SID,
    agent: "build" as SessionContext["agent"],
    model: MODEL,
    system: [text("instructions")],
    tools: { run: { description: "run", input: { type: "object" } } },
    options: { temperature: 0.1 },
    messages: messages.slice(),
    ...overrides,
  } satisfies SessionContext;
}

type ContextOptions = Parameters<typeof createContext>[0];
type FixturePort<P extends "observer" | "reflector"> =
  NonNullable<ContextOptions[P]> extends {
    run: (input: infer Input) => Promise<infer Output>;
  }
    ? {
        available(): boolean;
        run(input: Input): Promise<ObservationText & Partial<Output>>;
      }
    : never;

type HarnessOptions = Partial<Omit<ContextOptions, "host" | "store" | "observer" | "reflector">> & {
  host?: Partial<ContextHost>;
  storage?: ReturnType<typeof memoryStorage>;
  store?: (store: ReturnType<typeof createMemoryStore>) => MemoryStore;
  observer?: FixturePort<"observer">;
  reflector?: FixturePort<"reflector">;
};

export function fixture(options: HarnessOptions = {}) {
  let now = START;
  let seq = 0;
  const rows = new Map<string, RowFact>();
  const raw: RequestMessage[] = [];
  const store = options.storage ? createStore(options.storage) : createMemoryStore();
  const { observer, reflector } = options;
  const om = createContext({
    ...options,
    observer: observer && {
      available: () => observer.available(),
      run: async (input) => ({
        model: "fixture/observer",
        attempts: [],
        ...(await observer.run(input)),
      }),
    },
    reflector: reflector && {
      available: () => reflector.available(),
      run: async (input) => ({
        model: "fixture/reflector",
        level: 1,
        attempts: [],
        ...(await reflector.run(input)),
      }),
    },
    host: {
      rows: async () => rows,
      owns: async () => true,
      directoryOf: async () => "/fixture",
      forkOf: async () => undefined,
      hasTool: async () => false,
      parentOf: async (id) => (id === CHILD ? SID : undefined),
      titleOf: async () => "Fixture session title",
      cacheTtlMs: async () => 10 * MINUTE,
      inputWindow: async () => 200_000,
      ...options.host,
    },
    store: options.store?.(store) ?? store,
    clock: options.clock ?? (() => now),
    timeZone: "UTC",
  });
  return {
    ...om,
    rows,
    raw,
    store,
    get now() {
      return now;
    },
    advance(ms: number) {
      now += ms;
    },
    user(content = "ask", kind: "request" | "injected" = "request", goal = false) {
      const id = `u${++seq}`;
      raw.push({ id, role: "user", content: [text(content)] });
      rows.set(
        id,
        kind === "request"
          ? { kind, goal, createdAt: now }
          : { kind, type: "synthetic", goal, createdAt: now },
      );
      return id;
    },
    assistant(content = "answer", provider = MODEL.providerID) {
      const id = `a${++seq}`;
      raw.push({ id, role: "assistant", content: [text(content)] });
      rows.set(id, { kind: "assistant", createdAt: now, provider, failed: false });
      return id;
    },
    tool(value: number | string | ToolResult, between?: RequestMessage) {
      const id = `a${++seq}`;
      const call = `call-${id}`;
      raw.push({
        id,
        role: "assistant",
        content: [{ type: "tool-call", name: "read", id: call, input: {} }],
      });
      if (between) raw.push(between);
      raw.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            name: "read",
            id: call,
            result:
              typeof value === "object"
                ? value
                : { type: "text", value: typeof value === "number" ? bulk(value) : value },
          },
        ],
      });
      rows.set(id, {
        kind: "assistant",
        createdAt: now,
        provider: MODEL.providerID,
        failed: false,
      });
      return id;
    },
    async send(overrides: Partial<SessionContext> = {}) {
      const event: SessionContext = requestEvent(raw, overrides);
      await om.context(event);
      return event;
    },
    async compact(checkpoint?: string, overrides: Partial<SessionContext> = {}) {
      if (checkpoint) {
        rows.set(checkpoint, {
          kind: "injected",
          type: "compaction",
          goal: false,
          createdAt: now,
          checkpoint: { status: "running", reason: "manual" },
        });
      }
      const event: SessionCompaction = requestEvent(raw, overrides);
      await om.compaction(event);
      return event.result;
    },
    finishCompaction(checkpoint: string, metadata?: Record<string, unknown>) {
      const running = rows.get(checkpoint);
      const fields = { kind: "injected", type: "compaction", goal: false } as const;
      const createdAt = running?.createdAt ?? now;
      if (metadata === undefined) {
        rows.set(checkpoint, {
          ...fields,
          createdAt,
          checkpoint: { status: "failed", reason: "manual" },
        });
        return;
      }
      rows.clear();
      rows.set(checkpoint, {
        ...fields,
        createdAt,
        checkpoint: {
          status: "completed",
          native: false,
          preparation:
            typeof metadata.omPreparation === "string" ? metadata.omPreparation : undefined,
          keepID: typeof metadata.keepID === "string" ? metadata.keepID : undefined,
        },
      });
      raw.splice(0, raw.length, {
        id: checkpoint,
        role: "user",
        content: [text("Host checkpoint")],
      });
    },
    buffer(
      id: string,
      unitIds: readonly string[],
      messageTokens: number,
      observationTokens = 100,
      fields: Pick<ObservationText, "task" | "suggestion"> = {
        task: "finish the fixture",
        suggestion: "check the result",
      },
    ) {
      return store.commit({
        sessionId: SID,
        anchor: raw.at(-1)?.id ?? unitIds.at(-1) ?? "fixture",
        at: now,
        seen: historyRows(rows).map(({ id, type, created }) => [id, type, created]),
        change: {
          kind: "buffer",
          chunk: {
            id,
            unitIds,
            range: `${unitIds[0]}:${unitIds.at(-1)}`,
            messageTokens,
            observationTokens,
            observations: `Date: November 30, 2026\n- Memory ${id}`,
            ...fields,
          },
        },
      });
    },
  };
}

export async function flushWork() {
  await setImmediate();
  await setImmediate();
}

export const bytes = (messages: readonly RequestMessage[]) =>
  messages.map((m) => JSON.stringify(m));
