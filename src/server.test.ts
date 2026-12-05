import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { RpcHandlers } from "@opencode/plugin/promise/rpc";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OM_RPC } from "./rpc.ts";
import plugin, { disabled, PLUGIN_ID } from "./server.ts";
import { memoryStorage } from "./store.ts";
import {
  fixture as contextFixture,
  MODEL,
  requestEvent,
  SID,
  START,
  text,
} from "./test/context-fixtures.ts";
import { user } from "./test/engine-fixtures.ts";
import { statusV1Schema } from "./test/fixtures/status-v1.ts";

const location = { directory: "/fixture" };
type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>;

function fakeHost(
  version: string | null = "2.4.3",
  history: History = [],
  options: Plugin.Context["options"] = {},
) {
  const dispose = vi.fn(async () => {});
  const register = vi.fn(
    async (
      _definition: { id: string; methods: object; events: object },
      _handlers: Pick<RpcHandlers<typeof OM_RPC>, "status">,
    ) => ({ dispose, events: { emit: async () => {} } }),
  );
  const hook = vi.fn(async (_name: string, _handler: (event: SessionContext) => Promise<void>) => ({
    dispose,
  }));
  const ctx = {
    ...(version === null ? {} : { app: { name: "opencode", channel: "stable", version } }),
    location,
    options: { timeZone: "UTC", ...options },
    storage: memoryStorage(),
    rpc: Object.assign(() => ({ get: async () => null }), { register }),
    event: { subscribe: vi.fn(async function* () {}) },
    session: {
      hook,
      get: vi.fn(async () => ({ location })),
      list: async () => ({ data: [], cursor: {} }),
      context: async (_input: { sessionID: string }) => history,
      remove: vi.fn(async () => {}),
    },
    model: { list: vi.fn(async () => ({ data: [] })) },
    tool: { transform: vi.fn(async () => ({ dispose })), list: async () => [] },
  };
  return {
    ctx,
    register,
    hook,
    dispose,
    setup: () => plugin.setup(ctx as unknown as Plugin.Context),
    async shape(event: SessionContext) {
      const handler = hook.mock.calls.find(([name]) => name === "context")?.[1];
      if (!handler) throw new Error("No context hook registered");
      await handler(event);
    },
  };
}

type Status = RpcHandlers<typeof OM_RPC>["status"];

const status = (handler: Status) =>
  handler(
    { sessionID: SID },
    {
      signal: AbortSignal.timeout(1_000),
      error(...[type, message, data]) {
        throw Object.assign(new Error(message), { type, data });
      },
    },
  );

describe("plugin entry", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("exports a promise plugin definition", () => {
    expect(plugin.id).toBe(PLUGIN_ID);
    expect(typeof plugin.setup).toBe("function");
  });

  it("B63: is disabled only by OPENCODE_OM_DISABLE", () => {
    expect(disabled({})).toBe(false);
    expect(disabled({ OPENCODE_OM_DISABLE: "1" })).toBe(true);
    expect(disabled({ OPENCODE_OM_DISABLE: "true" })).toBe(true);
    expect(disabled({ OPENCODE_OM_DISABLE: "0" })).toBe(false);
  });

  it("B63: the disable flag keeps status available without registering hooks or tools", async () => {
    vi.stubEnv("OPENCODE_OM_DISABLE", "1");
    const paused = fakeHost();
    const cleanupPaused = await paused.setup();
    try {
      expect(paused.hook).not.toHaveBeenCalled();
      expect(paused.ctx.tool.transform).not.toHaveBeenCalled();
      const handlers = paused.register.mock.calls[0]?.[1];
      if (!handlers) throw new Error("No status RPC registered");
      await expect(status(handlers.status)).resolves.toMatchObject({
        paused: { kind: "disabled" },
      });
    } finally {
      await cleanupPaused?.();
    }

    vi.stubEnv("OPENCODE_OM_DISABLE", undefined);
    const enabled = fakeHost();
    const cleanupEnabled = await enabled.setup();
    try {
      expect(enabled.hook.mock.calls.map(([name]) => name)).toEqual([
        "context",
        "compaction",
        "generate",
        "fork",
      ]);
      expect(enabled.ctx.tool.transform).toHaveBeenCalledOnce();
    } finally {
      await cleanupEnabled?.();
    }
  });

  it("B54: OM omits a unit from the request without removing it from host context", async () => {
    vi.stubEnv("OPENCODE_OM_DISABLE", undefined);
    vi.stubEnv("OPENCODE_OM_TRACE", undefined);
    const history: History[number][] = [];
    const host = fakeHost("2.4.3", history);
    const f = contextFixture({ storage: host.ctx.storage });
    const omitted = f.assistant("earlier answer");
    const next = f.user("next request");
    history.push(
      {
        id: omitted,
        type: "assistant",
        agent: "build",
        model: MODEL,
        time: { created: START, completed: START },
        content: [text("earlier answer")],
        finish: "stop",
      },
      { id: next, type: "user", time: { created: START }, text: "next request" },
    );
    await f.buffer("history", [omitted], 6_100);
    await f.store.commit({
      sessionId: SID,
      anchor: next,
      at: START,
      change: {
        kind: "activate",
        chunkIds: ["history"],
        trigger: "threshold",
        visibleUnits: [user(next)],
      },
    });
    await f.dispose();
    const before = structuredClone(history);
    const cleanup = await host.setup();
    try {
      const event = requestEvent(f.raw);
      await host.shape(event);
      expect(event.messages.flatMap(({ id }) => id ?? [])).toEqual([next]);
      expect(host.ctx.session.remove).not.toHaveBeenCalled();
      await expect(host.ctx.session.context({ sessionID: SID })).resolves.toEqual(before);
    } finally {
      await cleanup?.();
    }
  });

  it("B64: OPENCODE_OM_TRACE appends JSONL for successive context requests", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-om-trace-"));
    const file = join(dir, "trace.jsonl");
    vi.stubEnv("OPENCODE_OM_DISABLE", undefined);
    vi.stubEnv("OPENCODE_OM_TRACE", file);
    const host = fakeHost();
    try {
      const cleanup = await host.setup();
      try {
        await host.shape(requestEvent([]));
        await host.shape(requestEvent([]));
        const lines = readFileSync(file, "utf8").split("\n");
        expect(lines.pop()).toBe("");
        expect(lines.map((line) => JSON.parse(line)).filter(({ lane }) => lane)).toEqual([
          { sessionID: SID, lane: "primary" },
          { sessionID: SID, lane: "primary" },
        ]);
      } finally {
        await cleanup?.();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("B65/B67: a supported host uses the configured model before the default chain", async () => {
    vi.stubEnv("OPENCODE_OM_DISABLE", undefined);
    const host = fakeHost("2.4.10", [], { model: "fixture/observer" });
    const cleanup = await host.setup();
    try {
      expect(host.hook.mock.calls.map(([name]) => name)).toContain("context");
      const handlers = host.register.mock.calls[0]?.[1];
      if (!handlers) throw new Error("No status RPC registered");
      const result = await status(handlers.status);
      if (!result || !("models" in result)) throw new Error("No model status returned");
      expect(result.models.chain[0]).toBe("fixture/observer");
    } finally {
      await cleanup?.();
    }
  });

  it.each(["2.4.2", "2.4.3-rc.1", "2.4.4-..", "2.4.4-01", "unknown", null])(
    "B67: OpenCode %s registers only the paused status RPC",
    async (version) => {
      vi.stubEnv("OPENCODE_OM_DISABLE", undefined);
      const host = fakeHost(version);
      const cleanup = await host.setup();
      try {
        expect(host.register).toHaveBeenCalledTimes(1);
        const [definition, handlers] = host.register.mock.calls[0] ?? [];
        expect(Object.keys(definition?.methods ?? {})).toEqual(["status"]);
        expect(Object.keys(definition?.events ?? {})).toEqual([]);
        expect(Object.keys(handlers ?? {})).toEqual(["status"]);
        expect(host.ctx.model.list).not.toHaveBeenCalled();
        expect(host.ctx.event.subscribe).not.toHaveBeenCalled();
        expect(host.hook).not.toHaveBeenCalled();
        expect(host.ctx.tool.transform).not.toHaveBeenCalled();
        if (!handlers) throw new Error("No status RPC registered");
        const decoded = statusV1Schema.parse(await status(handlers.status));
        expect(decoded.paused).toEqual({
          kind: "disabled",
          reason: expect.stringContaining("2.4.3"),
        });
        expect(decoded.paused?.reason).toContain(version ?? "unknown");
        host.ctx.session.get.mockResolvedValue({ location: { directory: "/moved" } });
        await expect(status(handlers.status)).rejects.toMatchObject({
          type: "wrong_location",
          data: { directory: "/moved" },
        });
      } finally {
        await cleanup?.();
      }
      expect(host.dispose).toHaveBeenCalledTimes(1);
    },
  );
});
