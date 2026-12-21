import type { RpcHandlers, RpcRegistration } from "@opencode/plugin/promise/rpc";
import { afterEach, expect, it, vi } from "vitest";
import { attachStatusRpc, type OM_RPC, type StatusSource } from "../rpc.ts";
import { PLUGIN_ID } from "../server.ts";
import { STATUS_VERSION } from "../status.ts";
import { fixture as contextFixture, SID } from "./context-fixtures.ts";

const status: NonNullable<Awaited<ReturnType<StatusSource["status"]>>> = {
  v: STATUS_VERSION,
  sessionID: "ses_root",
  at: 0,
  pendingTokens: null,
  unbufferedTokens: null,
  bufferedChunks: 0,
  threshold: 30_000,
  blockAfter: 60_000,
  memoryTokens: 825,
  reflectionTokens: 40_000,
  work: {},
  backoff: {},
  models: { chain: [], available: [] },
  recent: [],
};

async function fixture(overrides: Partial<StatusSource> = {}) {
  const source: StatusSource = {
    async scope(sessionID) {
      if (sessionID === "ses_child") return { kind: "subagent" };
      if (sessionID === "ses_other") return { kind: "wrong_location", directory: "/other" };
      return { kind: "primary" };
    },
    async status(sessionID) {
      return { ...status, sessionID };
    },
    async observations() {
      return { text: "Active memory", tokens: 825 };
    },
    ...overrides,
  };
  const emit = vi.fn<RpcRegistration<typeof OM_RPC>["events"]["emit"]>(async () => {});
  const dispose = vi.fn(async () => {});
  const register = vi.fn(
    async (_definition: typeof OM_RPC, _handlers: RpcHandlers<typeof OM_RPC>) => ({
      events: { emit },
      dispose,
    }),
  );
  const publisher = await attachStatusRpc({ register }, source);
  const [definition, handlers] = register.mock.calls[0] ?? [];
  if (!definition || !handlers) throw new Error("OM RPC was not registered");
  const context = {
    signal: new AbortController().signal,
    error(type: string, message: string, data?: unknown): never {
      throw Object.assign(new Error(message), { type, data });
    },
  };
  return { definition, publisher, emit, dispose, handlers, context };
}

afterEach(() => vi.useRealTimers());

it("B60: changed coalesces each session independently on a 250 ms trailing edge", async () => {
  vi.useFakeTimers();
  const { definition, publisher, emit, handlers, context } = await fixture();
  expect(definition.id).toBe(PLUGIN_ID);
  publisher.changed("ses_root");
  publisher.changed("ses_child");
  publisher.changed("ses_other");
  publisher.changed("ses_second");
  await vi.advanceTimersByTimeAsync(100);
  publisher.changed("ses_root");
  await vi.advanceTimersByTimeAsync(149);
  expect(emit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(emit.mock.calls.map(([, event]) => event.sessionID)).toEqual(["ses_second"]);
  await vi.advanceTimersByTimeAsync(99);
  expect(emit).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(emit.mock.calls.at(-1)).toEqual([
    "changed",
    { sessionID: "ses_root", status: await handlers.status({ sessionID: "ses_root" }, context) },
  ]);
  expect(emit).toHaveBeenCalledTimes(2);
  await publisher.dispose();
});

it("B60: dispose cancels timers and suppresses an in-flight snapshot", async () => {
  vi.useFakeTimers();
  const reading = Promise.withResolvers<void>();
  const snapshot = Promise.withResolvers<typeof status>();
  const { publisher, emit, dispose } = await fixture({
    status() {
      reading.resolve();
      return snapshot.promise;
    },
  });
  publisher.changed("ses_root");
  await vi.advanceTimersByTimeAsync(250);
  await reading.promise;
  publisher.changed("ses_second");
  await publisher.dispose();
  await publisher.dispose();
  publisher.changed("ses_third");
  snapshot.resolve(status);
  await vi.advanceTimersByTimeAsync(250);
  expect(emit).not.toHaveBeenCalled();
  expect(dispose).toHaveBeenCalledTimes(1);
});

it("B60: status returns null for a subagent and wrong_location for another location", async () => {
  const { publisher, handlers, context } = await fixture();
  await expect(handlers.status({ sessionID: "ses_child" }, context)).resolves.toBeNull();
  await expect(handlers.status({ sessionID: "ses_other" }, context)).rejects.toMatchObject({
    type: "wrong_location",
    data: { directory: "/other" },
  });
  await publisher.dispose();
});

it("B62: observations returns memory only for a primary session in this location", async () => {
  const { publisher, handlers, context } = await fixture();
  await expect(handlers.observations({ sessionID: "ses_root" }, context)).resolves.toEqual({
    text: "Active memory",
    tokens: 825,
  });
  await expect(handlers.observations({ sessionID: "ses_child" }, context)).resolves.toBeNull();
  await expect(handlers.observations({ sessionID: "ses_other" }, context)).resolves.toBeNull();
  await publisher.dispose();
});

it("B71: a hidden primary status returns null and emits a null change", async () => {
  vi.useFakeTimers();
  const { publisher, emit, handlers, context } = await fixture({
    status: async () => null,
  });
  await expect(handlers.status({ sessionID: "ses_root" }, context)).resolves.toBeNull();
  publisher.changed("ses_root");
  await vi.advanceTimersByTimeAsync(250);
  expect(emit).toHaveBeenCalledWith("changed", { sessionID: "ses_root", status: null });
  await publisher.dispose();
});

it("B60/B63: a disabled plugin answers the status RPC with paused disabled", async () => {
  const om = contextFixture({
    disabled: true,
    models: () => ({ chain: ["fixture/offline"], available: [], reason: "No model" }),
  });
  const { publisher, handlers, context } = await fixture(om);
  expect(await handlers.status({ sessionID: SID }, context)).toMatchObject({
    v: 1,
    sessionID: SID,
    pendingTokens: null,
    paused: { kind: "disabled" },
  });
  await publisher.dispose();
  await om.dispose();
});
