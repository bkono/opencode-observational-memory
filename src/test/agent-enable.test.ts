import type { RpcHandlers, RpcRegistration } from "@opencode/plugin/promise/rpc";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { expect, test, vi } from "vitest";
import { parseActivationConfig } from "../activation-config.ts";
import { attachStatusRpc, type OM_RPC, type StatusPublisher } from "../rpc.ts";
import type { RequestMessage } from "../units.ts";
import { bulk, fixture, flushWork, MINUTE, requestEvent, SID, text } from "./context-fixtures.ts";
import { statusV1Schema } from "./fixtures/status-v1.ts";

const observed = { observations: "- Observed the history", observationTokens: 10 };

function history(f: ReturnType<typeof fixture>) {
  const first = f.user("First request");
  f.assistant(bulk(61_000));
  f.advance(11 * MINUTE);
  const last = f.user("Latest request");
  return { first, last };
}

async function publishedMemory(f: ReturnType<typeof fixture>) {
  const old = f.user("Old secret request");
  f.assistant("Old answer");
  const anchor = f.user("Next request");
  await f.buffer("active", [old], 10, 120);
  await f.store.commit({
    sessionId: SID,
    anchor,
    at: f.now,
    change: { kind: "activate", chunkIds: ["active"], trigger: "threshold", visibleUnits: [] },
  });
  return { old, anchor };
}

async function attachRpc(f: ReturnType<typeof fixture>) {
  const emit = vi.fn<RpcRegistration<typeof OM_RPC>["events"]["emit"]>(async () => {});
  const register = vi.fn(
    async (_definition: typeof OM_RPC, _handlers: RpcHandlers<typeof OM_RPC>) => ({
      events: { emit },
      dispose: vi.fn(async () => {}),
    }),
  );
  const publisher = await attachStatusRpc({ register }, f);
  const handlers = register.mock.calls[0]?.[1];
  if (!handlers) throw new Error("OM RPC was not registered");
  const context = {
    signal: new AbortController().signal,
    error(type: string, message: string, data?: unknown): never {
      throw Object.assign(new Error(message), { type, data });
    },
  };
  return { publisher, emit, handlers, context };
}

const tools = {
  run: { description: "run", input: { type: "object" } },
  om_recall: { description: "Recall", input: { type: "object" } },
};

function shownObservations(messages: readonly RequestMessage[]) {
  const part = messages[0]?.content[0];
  const match =
    part?.type === "text"
      ? /<observations>\n([\s\S]+?)\n<\/observations>/.exec(part.text)
      : undefined;
  return match?.[1];
}

test("B71: config parses the global default and per-agent enable overrides", () => {
  const omitted = parseActivationConfig({});
  expect(omitted.resolve("build")).toEqual({ enabled: true });
  expect(omitted.resolve(undefined)).toEqual({ enabled: true });

  const disabled = parseActivationConfig({
    enabled: false,
    activationByAgent: { "sbd-lead": { enabled: true } },
  });
  expect(disabled.resolve("sbd-lead")).toEqual({ enabled: true });
  expect(disabled.resolve("build")).toEqual({ enabled: false });
  expect(disabled.resolve(undefined)).toEqual({ enabled: false });

  const enabled = parseActivationConfig({
    enabled: true,
    activationByAgent: {
      build: { enabled: false },
      lead: { enabled: true, pendingTokens: 100_000, atWakeOnly: true },
      inheriting: { pendingTokens: 100_000 },
    },
  });
  expect(enabled.resolve("build")).toEqual({ enabled: false });
  expect(enabled.resolve("lead")).toEqual({
    enabled: true,
    profile: { pendingTokens: 100_000, atWakeOnly: true },
  });
  expect(enabled.resolve("inheriting")).toEqual({
    enabled: true,
    profile: { pendingTokens: 100_000, atWakeOnly: false },
  });

  const offWithProfile = parseActivationConfig({
    enabled: false,
    activationByAgent: { inheriting: { pendingTokens: 100_000 } },
  });
  expect(offWithProfile.resolve("inheriting")).toEqual({ enabled: false });
});

test("B71: invalid enabled values are ignored with a stderr line", () => {
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    expect(parseActivationConfig({ enabled: "yes" }).resolve("build")).toEqual({ enabled: true });
    expect(stderr.mock.calls.map(([line]) => line)).toContain(
      "[opencode-om] ignored invalid enabled option\n",
    );

    stderr.mockClear();
    const override = parseActivationConfig({
      enabled: false,
      activationByAgent: { lead: { enabled: "yes" } },
    });
    expect(override.resolve("lead")).toEqual({ enabled: false });
    expect(stderr.mock.calls.map(([line]) => line)).toContain(
      '[opencode-om] ignored invalid activation override for "lead"\n',
    );

    stderr.mockClear();
    const invalidProfile = parseActivationConfig({
      activationByAgent: { lead: { enabled: true, pendingTokens: 10 } },
    });
    expect(invalidProfile.resolve("lead")).toEqual({ enabled: true });
    expect(stderr.mock.calls.map(([line]) => line)).toContain(
      '[opencode-om] ignored invalid activation override for "lead"\n',
    );
  } finally {
    stderr.mockRestore();
  }
});

test("B71: enabled omitted keeps default observation behavior", async () => {
  const run = vi.fn(async () => observed);
  const f = fixture({ observer: { available: () => true, run } });
  f.user("Ask");
  f.assistant(bulk(7_000));
  await f.send({ agent: "build" as SessionContext["agent"] });
  await flushWork();
  expect(run).toHaveBeenCalledTimes(1);
  expect(f.store.records(SID)).toMatchObject([{ kind: "chunk" }]);
});

test("B71: off with no published memory leaves messages raw, removes recall, and starts no model work", async () => {
  const run = vi.fn(async () => observed);
  const reflect = vi.fn(async () => ({ observations: "- Reflected", observationTokens: 10 }));
  const trace = vi.fn();
  const f = fixture({
    activation: parseActivationConfig({ enabled: false }),
    observer: { available: () => true, run },
    reflector: { available: () => true, run: reflect },
    trace,
  });
  history(f);
  const event = requestEvent(f.raw, { tools: { ...tools } });
  const input = event.messages;
  const before = structuredClone(event.messages);
  await f.context(event);
  expect(event.messages).toEqual(input);
  expect(event.messages).toEqual(before);
  expect(JSON.stringify(event.messages)).not.toContain("<system-reminder>");
  expect(Object.hasOwn(event.tools, "om_recall")).toBe(false);
  expect(Object.hasOwn(event.tools, "run")).toBe(true);
  expect(run).not.toHaveBeenCalled();
  expect(reflect).not.toHaveBeenCalled();
  expect(f.store.records(SID)).toEqual([]);
  expect(trace).toHaveBeenCalledWith({ sessionID: SID, lane: "disabled" });
  await flushWork();
  expect(run).not.toHaveBeenCalled();
  expect(reflect).not.toHaveBeenCalled();
  expect(f.store.records(SID)).toEqual([]);
});

test("B71: the same history on an enabled agent observes", async () => {
  const run = vi.fn(async () => observed);
  const f = fixture({
    activation: parseActivationConfig({ enabled: true }),
    observer: { available: () => true, run },
  });
  history(f);
  const event = await f.send();
  expect(run).toHaveBeenCalled();
  expect(f.store.records(SID).some(({ kind }) => kind === "chunk")).toBe(true);
  expect(JSON.stringify(event.messages)).toContain("Observed the history");
});

test("B71: off generate with no published memory leaves messages raw and removes recall", async () => {
  const run = vi.fn(async () => observed);
  const f = fixture({
    activation: parseActivationConfig({ enabled: false }),
    observer: { available: () => true, run },
  });
  history(f);
  const request = requestEvent([...f.raw, { role: "user", content: [text("Goal judge")] }], {
    tools: { ...tools },
  });
  const input = request.messages;
  const before = structuredClone(request.messages);
  await f.generate(request);
  expect(request.messages).toEqual(input);
  expect(request.messages).toEqual(before);
  expect(JSON.stringify(request.messages)).not.toContain("<system-reminder>");
  expect(Object.hasOwn(request.tools, "om_recall")).toBe(false);
  expect(run).not.toHaveBeenCalled();
  expect(f.store.records(SID)).toEqual([]);
});

test("B71: the same generate on an enabled agent projects the request", async () => {
  const run = vi.fn(async () => observed);
  const f = fixture({
    activation: parseActivationConfig({ enabled: true }),
    observer: { available: () => true, run },
  });
  history(f);
  const request = requestEvent([...f.raw, { role: "user", content: [text("Goal judge")] }], {
    tools: { ...tools },
  });
  const input = request.messages;
  const before = structuredClone(input);
  await f.generate(request);
  expect(request.messages).not.toEqual(before);
  expect(JSON.stringify(request.messages)).toContain("<system-reminder>");
  expect(Object.hasOwn(request.tools, "om_recall")).toBe(true);
  expect(run).not.toHaveBeenCalled();
  expect(f.store.records(SID)).toEqual([]);
});

test("B71: off with published memory keeps the projection and recall without new work", async () => {
  const run = vi.fn(async () => observed);
  const reflect = vi.fn(async () => ({ observations: "- Reflected", observationTokens: 10 }));
  const trace = vi.fn();
  const f = fixture({
    activation: parseActivationConfig({
      enabled: false,
      activationByAgent: { "sbd-lead": { enabled: true } },
    }),
    observer: { available: () => true, run },
    reflector: { available: () => true, run: reflect },
    trace,
  });
  const { old } = await publishedMemory(f);
  const enabled = await f.send({ agent: "sbd-lead" as SessionContext["agent"] });
  expect(JSON.stringify(enabled.messages)).toContain("Memory active");
  expect(enabled.messages.some(({ id }) => id === old)).toBe(false);
  const records = f.store.records(SID);
  trace.mockClear();
  run.mockClear();
  reflect.mockClear();
  const added = f.assistant(bulk(7_000));
  const event = await f.send({
    agent: "build" as SessionContext["agent"],
    tools: { ...tools },
  });
  expect(JSON.stringify(event.messages)).toContain("Memory active");
  expect(event.messages.some(({ id }) => id === old)).toBe(false);
  expect(event.messages.some(({ id }) => id === added)).toBe(true);
  expect(Object.hasOwn(event.tools, "om_recall")).toBe(true);
  expect(run).not.toHaveBeenCalled();
  expect(reflect).not.toHaveBeenCalled();
  expect(f.store.records(SID)).toEqual(records);
  expect(
    trace.mock.calls.some(
      ([entry]) => entry.event === "generate-shaped" || entry.event === "generate-raw",
    ),
  ).toBe(false);
  expect(trace).toHaveBeenCalledWith({ sessionID: SID, lane: "disabled" });
  await flushWork();
  expect(run).not.toHaveBeenCalled();
  expect(reflect).not.toHaveBeenCalled();
  expect(f.store.records(SID)).toEqual(records);
  expect(await f.recall(SID, { range: old })).toContain("Old secret request");
});

test("B71: off generate with published memory keeps the projection and primary recall view", async () => {
  const run = vi.fn(async () => observed);
  const f = fixture({
    activation: parseActivationConfig({
      enabled: false,
      activationByAgent: { "sbd-lead": { enabled: true } },
    }),
    observer: { available: () => true, run },
  });
  await publishedMemory(f);
  await f.send({ agent: "sbd-lead" as SessionContext["agent"] });
  const records = f.store.records(SID);
  run.mockClear();
  const request = requestEvent([...f.raw, { role: "user", content: [text("Goal judge secret")] }], {
    agent: "build" as SessionContext["agent"],
    tools: { ...tools },
  });
  await f.generate(request);
  expect(JSON.stringify(request.messages)).toContain("Memory active");
  expect(Object.hasOwn(request.tools, "om_recall")).toBe(true);
  expect(run).not.toHaveBeenCalled();
  expect(f.store.records(SID)).toEqual(records);
  expect(await f.recall(SID, { query: "Goal judge secret" })).not.toContain("Goal judge secret");
});

test("B71: off first request previews a completed OM preparation and keeps recall", async () => {
  let storedAgent = "build";
  const f = fixture({
    activation: parseActivationConfig({ activationByAgent: { plan: { enabled: false } } }),
    host: { agentOf: async () => storedAgent },
  });
  f.user("Warm request");
  await f.send({ agent: "build" as SessionContext["agent"] });
  const old = f.user(bulk(5_000));
  f.assistant();
  await f.buffer("prepared", [old], 5_000);
  const prepared = await f.compact();
  expect(prepared?.metadata?.omPreparation).toBeDefined();
  f.finishCompaction("checkpoint", prepared?.metadata);
  f.user("Next request");
  storedAgent = "plan";
  const status = await f.status(SID);
  expect(status).not.toBeNull();
  expect(status?.paused).toEqual({ kind: "disabled", reason: "OM is off for agent plan." });
  expect(status?.memoryTokens).toBe(100);
  const observations = await f.observations(SID);
  expect(observations?.tokens).toBe(100);
  const records = f.store.records(SID);
  const event = await f.send({
    agent: "plan" as SessionContext["agent"],
    tools: { ...tools },
  });
  expect(JSON.stringify(event.messages)).toContain("Memory prepared");
  expect(Object.hasOwn(event.tools, "om_recall")).toBe(true);
  expect(f.store.records(SID)).toEqual(records);
  expect(observations?.text).toBe(shownObservations(event.messages));
});

test("B71: off request with an older section previews the new preparation too", async () => {
  let storedAgent = "build";
  const f = fixture({
    activation: parseActivationConfig({ activationByAgent: { plan: { enabled: false } } }),
    host: { agentOf: async () => storedAgent },
  });
  await publishedMemory(f);
  await f.send({ agent: "build" as SessionContext["agent"] });
  const old = f.user(bulk(5_000));
  f.assistant();
  await f.buffer("prepared", [old], 5_000);
  const prepared = await f.compact();
  expect(prepared?.metadata?.omPreparation).toBeDefined();
  f.finishCompaction("checkpoint", prepared?.metadata);
  f.user("Next request");
  storedAgent = "plan";
  const status = await f.status(SID);
  expect(status).not.toBeNull();
  expect(status?.paused).toEqual({ kind: "disabled", reason: "OM is off for agent plan." });
  expect(status?.memoryTokens).toBe(220);
  const observations = await f.observations(SID);
  expect(observations?.tokens).toBe(220);
  const records = f.store.records(SID);
  const event = await f.send({
    agent: "plan" as SessionContext["agent"],
    tools: { ...tools },
  });
  expect(JSON.stringify(event.messages)).toContain("Memory active");
  expect(JSON.stringify(event.messages)).toContain("Memory prepared");
  expect(Object.hasOwn(event.tools, "om_recall")).toBe(true);
  expect(f.store.records(SID)).toEqual(records);
  expect(observations?.text).toBe(shownObservations(event.messages));
});

test("B71: off context refreshes recall for messages that arrived while off", async () => {
  const f = fixture({
    activation: parseActivationConfig({
      enabled: false,
      activationByAgent: { "sbd-lead": { enabled: true } },
    }),
  });
  await publishedMemory(f);
  await f.send({ agent: "sbd-lead" as SessionContext["agent"] });
  f.user("Off-period recall detail");
  await f.send({ agent: "build" as SessionContext["agent"], tools: { ...tools } });
  expect(await f.recall(SID, { query: "Off-period recall detail" })).toContain(
    "Off-period recall detail",
  );
});

test("B71: off context refreshes recall after a host checkpoint", async () => {
  const f = fixture({
    activation: parseActivationConfig({
      enabled: false,
      activationByAgent: { "sbd-lead": { enabled: true } },
    }),
    host: { hasTool: async () => true },
  });
  await publishedMemory(f);
  await f.send({ agent: "sbd-lead" as SessionContext["agent"] });
  f.advance(10);
  const checkpoint = f.user("Host checkpoint", "injected");
  f.rows.set(checkpoint, { kind: "injected", type: "compaction", goal: false, createdAt: f.now });
  f.raw.splice(0, f.raw.length - 1);
  for (const id of f.rows.keys()) if (id !== checkpoint) f.rows.delete(id);
  f.user("After checkpoint");
  await f.send({
    agent: "build" as SessionContext["agent"],
    tools: {
      ...tools,
      execute: { description: "execute", input: { type: "object" } },
    },
  });
  const recalled = await f.recall(SID, { query: "Old secret request" });
  expect(recalled).toContain("No matching raw history");
  expect(recalled).toContain("opencode.session.search");
});

test("B71: switching off retires in-flight background work without writing a record", async () => {
  const pending = Promise.withResolvers<typeof observed>();
  const run = vi.fn(() => pending.promise);
  const f = fixture({
    activation: parseActivationConfig({
      enabled: true,
      activationByAgent: { build: { enabled: false } },
    }),
    observer: { available: () => true, run },
  });
  f.user("Ask");
  f.assistant(bulk(7_000));
  await f.send({ agent: "plan" as SessionContext["agent"] });
  await flushWork();
  expect(run).toHaveBeenCalledTimes(1);
  await f.send({ agent: "build" as SessionContext["agent"] });
  pending.resolve(observed);
  await flushWork();
  expect(f.store.records(SID)).toEqual([]);
});

test("B71: enabling the agent again observes messages accumulated while off", async () => {
  const run = vi.fn(async (_input: { readonly transcript: string }) => observed);
  const f = fixture({
    activation: parseActivationConfig({
      enabled: false,
      activationByAgent: { "sbd-lead": { enabled: true } },
    }),
    observer: { available: () => true, run },
  });
  f.user("Ask before switching off");
  const off = await f.send({ agent: "build" as SessionContext["agent"] });
  await flushWork();
  expect(off.messages).toEqual(f.raw);
  expect(run).not.toHaveBeenCalled();
  expect(f.store.records(SID)).toEqual([]);
  f.assistant(`Off-period detail ${bulk(61_000)}`);
  const on = await f.send({ agent: "sbd-lead" as SessionContext["agent"] });
  await flushWork();
  expect(run).toHaveBeenCalled();
  const transcripts = run.mock.calls.map(([input]) => input.transcript).join("\n");
  expect(transcripts).toContain("Off-period detail");
  expect(f.store.records(SID).some(({ kind }) => kind === "chunk")).toBe(true);
  expect(JSON.stringify(on.messages)).toContain("Observed the history");
});

test.each([false, true])(
  "B71: off compaction retires in-flight observation without committing (enabled=%s)",
  async (enabled) => {
    const pending = Promise.withResolvers<typeof observed>();
    const run = vi.fn(() => pending.promise);
    const f = fixture({
      activation: parseActivationConfig({
        activationByAgent: enabled ? {} : { plan: { enabled: false } },
      }),
      host: { agentOf: async () => (enabled ? "build" : "plan") },
      observer: { available: () => true, run },
    });
    f.user("Ask");
    f.assistant(bulk(7_000));
    await f.send({ agent: "build" as SessionContext["agent"] });
    await flushWork();
    expect(run).toHaveBeenCalledTimes(1);
    const compacting = f.compact("check");
    if (!enabled) {
      expect(await compacting).toBeUndefined();
      pending.resolve(observed);
      await flushWork();
      expect(f.store.records(SID)).toEqual([]);
    } else {
      await flushWork();
      pending.resolve(observed);
      const result = await compacting;
      await flushWork();
      expect(result?.metadata?.omPreparation).toBeDefined();
      expect(f.store.records(SID).some(({ kind }) => kind === "chunk")).toBe(true);
    }
  },
);

test("B71: compaction while off leaves the host result unset and calls no observer", async () => {
  const run = vi.fn(async () => ({
    observations: "Observer receipt",
    observationTokens: 10,
  }));
  const f = fixture({
    activation: parseActivationConfig({
      enabled: true,
      activationByAgent: { build: { enabled: false } },
    }),
    host: { agentOf: async () => "build" },
    observer: { available: () => true, run },
  });
  f.user(bulk(3_000));
  f.assistant(bulk(2_500));
  f.user(bulk(2_100));
  expect(await f.compact("check", { agent: "plan" as SessionContext["agent"] })).toBeUndefined();
  expect(run).not.toHaveBeenCalled();
  expect(f.store.records(SID)).toEqual([]);
});

test("B71: compaction on an enabled session sets the host result", async () => {
  const run = vi.fn(async () => ({
    observations: "Observer receipt",
    observationTokens: 10,
  }));
  const f = fixture({
    activation: parseActivationConfig({ enabled: true }),
    host: { agentOf: async () => "build" },
    observer: { available: () => true, run },
  });
  f.user(bulk(3_000));
  f.assistant(bulk(2_500));
  const keep = f.user(bulk(2_100));
  expect(
    (await f.compact("check", { agent: "plan" as SessionContext["agent"] }))?.metadata?.keepID,
  ).toBe(keep);
  expect(run).toHaveBeenCalledTimes(1);
  expect(f.store.records(SID).map(({ kind }) => kind)).toEqual(["chunk", "preparation"]);
});

test("B71: compaction and status remember the last request agent when the host has none", async () => {
  const run = vi.fn(async () => ({
    observations: "Observer receipt",
    observationTokens: 10,
  }));
  const f = fixture({
    activation: parseActivationConfig({
      enabled: false,
      activationByAgent: { "sbd-lead": { enabled: true } },
    }),
    host: { agentOf: async () => undefined },
    observer: { available: () => true, run },
  });
  f.user(bulk(3_000));
  f.assistant(bulk(2_500));
  f.user(bulk(2_100));
  await f.send({ agent: "sbd-lead" as SessionContext["agent"] });
  const result = await f.compact("check", { agent: "plan" as SessionContext["agent"] });
  expect(result?.metadata?.keepID).toBeDefined();
  expect(run).toHaveBeenCalled();
  const status = await f.status(SID);
  expect(status).not.toBeNull();
  expect(status?.paused).toBeUndefined();
});

test("B71: the stored session agent wins over the last request agent", async () => {
  let storedAgent = "sbd-lead";
  const run = vi.fn(async () => ({
    observations: "Observer receipt",
    observationTokens: 10,
  }));
  const f = fixture({
    activation: parseActivationConfig({
      enabled: false,
      activationByAgent: { "sbd-lead": { enabled: true } },
    }),
    host: { agentOf: async () => storedAgent },
    observer: { available: () => true, run },
  });
  f.user("Small");
  await f.send({ agent: "sbd-lead" as SessionContext["agent"] });
  f.user(bulk(3_000));
  f.assistant(bulk(2_500));
  f.user(bulk(2_100));
  storedAgent = "build";
  expect(await f.compact("check")).toBeUndefined();
  expect(run).not.toHaveBeenCalled();
  expect(f.store.records(SID)).toEqual([]);

  let inverseAgent = "build";
  const inverse = fixture({
    activation: parseActivationConfig({
      enabled: false,
      activationByAgent: { "sbd-lead": { enabled: true } },
    }),
    host: { agentOf: async () => inverseAgent },
    observer: { available: () => true, run },
  });
  inverse.user("Small");
  await inverse.send({ agent: "build" as SessionContext["agent"] });
  inverse.user(bulk(3_000));
  inverse.assistant(bulk(2_500));
  inverse.user(bulk(2_100));
  inverseAgent = "sbd-lead";
  expect((await inverse.compact("check"))?.metadata?.keepID).toBeDefined();
});

test("B71: status RPC hides an off session without memory and pauses one with memory", async () => {
  let agent = "build";
  const f = fixture({
    activation: parseActivationConfig({
      enabled: false,
      activationByAgent: { "sbd-lead": { enabled: true } },
    }),
    host: { agentOf: async () => agent },
  });
  const rpc = await attachRpc(f);
  const status = () => rpc.handlers.status({ sessionID: SID }, rpc.context);
  const present = async () => {
    const value = await status();
    if (!value || "type" in value) throw new Error("Expected a status result");
    return value;
  };
  const observations = () => rpc.handlers.observations({ sessionID: SID }, rpc.context);
  try {
    expect(await f.scope(SID)).toEqual({ kind: "primary" });
    await expect(status()).resolves.toBeNull();
    await expect(observations()).resolves.toBeNull();

    agent = "sbd-lead";
    const enabled = await present();
    expect(enabled.paused).toBeUndefined();
    await expect(observations()).resolves.toEqual({ text: "", tokens: 0 });

    await publishedMemory(f);
    await f.send({ agent: "sbd-lead" as SessionContext["agent"] });
    agent = "build";
    await f.send({ agent: "build" as SessionContext["agent"] });
    const paused = await present();
    expect(statusV1Schema.parse(paused).paused).toEqual({
      kind: "disabled",
      reason: "OM is off for agent build.",
    });
    expect(paused.line).toContain("paused · OM is off for agent build.");
    await expect(observations()).resolves.toEqual({
      text: expect.stringContaining("Memory active"),
      tokens: 120,
    });

    agent = "sbd-lead";
    await f.send({ agent: "sbd-lead" as SessionContext["agent"] });
    const resumed = await present();
    expect(resumed.paused).toBeUndefined();
    expect(resumed.memoryTokens).toBe(120);
    agent = "build";
    await f.send({ agent: "build" as SessionContext["agent"] });
    expect((await present()).paused).toEqual({
      kind: "disabled",
      reason: "OM is off for agent build.",
    });
  } finally {
    await rpc.publisher.dispose();
    await f.dispose();
  }
});

test("B71: switching a session off publishes one null changed status and then stops", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let publisher: StatusPublisher | undefined;
  let storedAgent = "build";
  const f = fixture({
    activation: parseActivationConfig({
      enabled: true,
      activationByAgent: { plan: { enabled: false } },
    }),
    host: { agentOf: async () => storedAgent },
    changed: (id) => publisher?.changed(id),
  });
  try {
    const rpc = await attachRpc(f);
    publisher = rpc.publisher;
    f.user("Ask");
    f.assistant("Answer");
    await f.send({ agent: "build" as SessionContext["agent"] });
    await vi.advanceTimersByTimeAsync(250);
    rpc.emit.mockClear();

    storedAgent = "plan";
    await f.send({ agent: "plan" as SessionContext["agent"] });
    await vi.advanceTimersByTimeAsync(250);
    expect(rpc.emit).toHaveBeenCalledTimes(1);
    expect(rpc.emit).toHaveBeenCalledWith("changed", { sessionID: SID, status: null });

    rpc.emit.mockClear();
    await f.send({ agent: "plan" as SessionContext["agent"] });
    await vi.advanceTimersByTimeAsync(250);
    expect(rpc.emit).not.toHaveBeenCalled();
  } finally {
    await publisher?.dispose();
    await f.dispose();
    vi.useRealTimers();
  }
});

test("B71: switching a session with memory off publishes one paused changed status", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let publisher: StatusPublisher | undefined;
  let storedAgent = "build";
  const f = fixture({
    activation: parseActivationConfig({
      enabled: true,
      activationByAgent: { plan: { enabled: false } },
    }),
    host: { agentOf: async () => storedAgent },
    changed: (id) => publisher?.changed(id),
  });
  try {
    const rpc = await attachRpc(f);
    publisher = rpc.publisher;
    await publishedMemory(f);
    await f.send({ agent: "build" as SessionContext["agent"] });
    await vi.advanceTimersByTimeAsync(250);
    rpc.emit.mockClear();

    storedAgent = "plan";
    await f.send({ agent: "plan" as SessionContext["agent"] });
    await vi.advanceTimersByTimeAsync(250);
    expect(rpc.emit).toHaveBeenCalledTimes(1);
    expect(rpc.emit).toHaveBeenCalledWith(
      "changed",
      expect.objectContaining({
        sessionID: SID,
        status: expect.objectContaining({
          memoryTokens: 120,
          paused: { kind: "disabled", reason: "OM is off for agent plan." },
        }),
      }),
    );
    const event = rpc.emit.mock.calls[0]?.[1];
    expect(event?.status?.line).toContain("paused · OM is off for agent plan.");

    rpc.emit.mockClear();
    await f.send({ agent: "plan" as SessionContext["agent"] });
    await vi.advanceTimersByTimeAsync(250);
    expect(rpc.emit).not.toHaveBeenCalled();
  } finally {
    await publisher?.dispose();
    await f.dispose();
    vi.useRealTimers();
  }
});

test("B71: switching between two off agents publishes the new paused name once", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let publisher: StatusPublisher | undefined;
  let storedAgent = "plan";
  const f = fixture({
    activation: parseActivationConfig({
      activationByAgent: { plan: { enabled: false }, build: { enabled: false } },
    }),
    host: { agentOf: async () => storedAgent },
    changed: (id) => publisher?.changed(id),
  });
  try {
    const rpc = await attachRpc(f);
    publisher = rpc.publisher;
    await publishedMemory(f);
    await f.send({ agent: "plan" as SessionContext["agent"] });
    await vi.advanceTimersByTimeAsync(250);
    expect(rpc.emit).not.toHaveBeenCalled();

    storedAgent = "build";
    await f.send({ agent: "build" as SessionContext["agent"] });
    await vi.advanceTimersByTimeAsync(250);
    expect(rpc.emit).toHaveBeenCalledTimes(1);
    expect(rpc.emit).toHaveBeenCalledWith(
      "changed",
      expect.objectContaining({
        sessionID: SID,
        status: expect.objectContaining({
          paused: { kind: "disabled", reason: "OM is off for agent build." },
        }),
      }),
    );

    rpc.emit.mockClear();
    await f.send({ agent: "build" as SessionContext["agent"] });
    await vi.advanceTimersByTimeAsync(250);
    expect(rpc.emit).not.toHaveBeenCalled();
  } finally {
    await publisher?.dispose();
    await f.dispose();
    vi.useRealTimers();
  }
});
