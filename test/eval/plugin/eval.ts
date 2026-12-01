import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { estimateTokenCount } from "tokenx";
import { z } from "zod";
import { computeStatus } from "../../../src/engine/index.ts";
import { attachContext, attachProductionContext } from "../../../src/plugin.ts";
import { disabled, PLUGIN_ID } from "../../../src/server.ts";
import { createStore, type IndexEntry } from "../../../src/store.ts";
import { indexTranscript, transcriptTape } from "../../../src/units.ts";
import { attachFailoverFixture } from "./failover-fixture.ts";

type Call = { sessionID: string; ordinal: number; blocked: boolean };
const seedSchema = z.array(z.string().min(1)).min(1);
const timestamp = new Intl.DateTimeFormat("en-US", { timeZone: "UTC" });
const reflectorHeading = "## OBSERVATIONS TO REFLECT ON";
const blockingObserver = "never your observation work.";
const bufferedReflector = "Output <observations> every time.";

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const dir = process.env.OPENCODE_OM_EVAL_CAPTURE_DIR;
    if (!dir) throw new Error("Set OPENCODE_OM_EVAL_CAPTURE_DIR to record the eval");
    const now = () => performance.timeOrigin + performance.now();
    const emit = (entry: object) =>
      appendFileSync(join(dir, "trace.jsonl"), `${JSON.stringify({ at: now(), ...entry })}\n`, {
        mode: 0o600,
      });
    const scope = new AsyncLocalStorage<Call>();
    const callCounts = new Map<string, number>();
    const controlled = join(dir, "off");
    const isOff = (sessionID: string) => existsSync(join(controlled, sessionID));
    const base = createStore(ctx.storage);
    const store = {
      ...base,
      async commit(input: Parameters<typeof base.commit>[0], onReload?: () => void) {
        const before = base.records(input.sessionId).at(-1)?.seq ?? -1;
        const snapshot = await base.commit(input, onReload);
        for (const record of base.records(input.sessionId)) {
          if (record.seq <= before) continue;
          emit({
            event: "record",
            sessionID: input.sessionId,
            call: scope.getStore()?.ordinal,
            record,
          });
        }
        return snapshot;
      },
    };
    if (disabled())
      return (await attachContext(ctx, { store, timeZone: "UTC", disabled: true })).dispose;
    if (ctx.options.failoverFixture === true) await attachFailoverFixture(ctx.tool);
    const seedFile = process.env.OPENCODE_OM_EVAL_SEED;
    const seed = seedFile ? seedSchema.parse(JSON.parse(readFileSync(seedFile, "utf8"))) : [];
    const seeded = new Set<string>();
    const tokenMemo = new Map<string, number>();
    const parents = new Map<string, Promise<boolean>>();
    const primary = (sessionID: SessionContext["sessionID"]) => {
      const known = parents.get(sessionID);
      if (known) return known;
      const lookup = ctx.session.get({ sessionID }).then((info) => !info.parentID && !info.fork);
      parents.set(sessionID, lookup);
      return lookup;
    };
    async function seedMemory(event: SessionContext) {
      const { sessionID, messages } = event;
      const anchor = messages.findLast(({ id }) => id !== undefined)?.id;
      if (!anchor) throw new Error("Seed requires one stored prompt row");
      const rows = await ctx.session.context({ sessionID });
      const visible = new Set(messages.map(({ id }) => id));
      const seen = rows
        .filter(({ id }) => visible.has(id))
        .map(({ id, type, time }): IndexEntry => [id, type, time.created]);
      const chunkIds = [];
      let tokens = 0;
      for (const [i, observations] of seed.entries()) {
        const id = `eval-seed-${String(i).padStart(4, "0")}`;
        const observationTokens = estimateTokenCount(observations);
        tokens += observationTokens;
        chunkIds.push(id);
        await store.commit({
          sessionId: sessionID,
          anchor,
          seen,
          at: Date.now(),
          change: {
            kind: "buffer",
            chunk: {
              id,
              observations,
              observationTokens,
              unitIds: [id],
              range: `${id}a:${id}z`,
              messageTokens: 1,
              model: "openai/gpt-6.1-terra#medium",
            },
          },
        });
      }
      await store.commit({
        sessionId: sessionID,
        anchor,
        at: Date.now(),
        change: { kind: "activate", chunkIds, trigger: "block", visibleUnits: [] },
      });
      seeded.add(sessionID);
      emit({ event: "seed", sessionID, tokens, chunks: chunkIds.length });
    }
    const hook: Plugin.Context["session"]["hook"] = (name, handler, options) =>
      ctx.session.hook(
        name,
        async (event) => {
          if (isOff(event.sessionID)) {
            if ("tools" in event) delete event.tools.om_recall;
            return;
          }
          if (name !== "context" || !("tools" in event)) return handler(event);
          if (seed.length && !seeded.has(event.sessionID) && (await primary(event.sessionID)))
            await seedMemory(event);
          const ordinal = (callCounts.get(event.sessionID) ?? 0) + 1;
          callCounts.set(event.sessionID, ordinal);
          const call = { sessionID: event.sessionID, ordinal, blocked: false };
          const startedAt = now();
          const before = await store.inspect(event.sessionID);
          const { units } = indexTranscript(
            transcriptTape(event.messages, before.aliases),
            new Map(),
            timestamp,
            new Map(),
            {
              observedUnitIds: before.engine.observedUnitIds,
              memo: tokenMemo,
            },
          );
          const pendingTokens = computeStatus(units, before.engine).pendingTokens;
          const started = performance.now();
          await scope.run(call, () => handler(event));
          emit({
            event: "hook",
            sessionID: event.sessionID,
            call: ordinal,
            startedAt,
            hookMs: performance.now() - started,
            pendingTokens,
            blocked: call.blocked,
          });
        },
        options,
      );
    const text: Plugin.Context["experimental"]["generate"]["text"] = async (request, options) => {
      const call = scope.getStore();
      const kind = request.prompt.includes(reflectorHeading) ? "reflect" : "observe";
      const blocked =
        kind === "observe"
          ? request.prompt.includes(blockingObserver)
          : !request.prompt.endsWith(bufferedReflector);
      if (call && blocked) call.blocked = true;
      const { model } = request;
      const ref =
        model && `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`;
      const estimatedInputTokens =
        kind === "reflect" ? estimateTokenCount(request.prompt) : undefined;
      const started = performance.now();
      const describe = (reason: unknown) =>
        reason instanceof Error ? { name: reason.name, message: reason.message } : String(reason);
      function record(ok: boolean, error?: unknown) {
        const signal = options?.signal;
        emit({
          event: "generate",
          sessionID: call?.sessionID,
          call: call?.ordinal,
          kind,
          model: ref,
          blocked,
          ok: ok && !signal?.aborted,
          tag: error && typeof error === "object" && "_tag" in error ? error._tag : undefined,
          estimatedInputTokens,
          failure: ok ? undefined : describe(error),
          abortReason: signal?.aborted ? describe(signal.reason) : undefined,
          ms: performance.now() - started,
        });
      }
      try {
        const value = await ctx.experimental.generate.text(request, options);
        record(true);
        return value;
      } catch (error) {
        record(false, error);
        throw error;
      }
    };
    const om = await attachProductionContext(
      {
        ...ctx,
        session: { ...ctx.session, hook },
        experimental: { ...ctx.experimental, generate: { ...ctx.experimental.generate, text } },
      },
      { store, timeZone: "UTC", trace: emit },
    );
    return om.dispose;
  },
} satisfies Plugin.Plugin;
