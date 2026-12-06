import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Plugin } from "@opencode/plugin";
import type { RpcHandlers } from "@opencode/plugin/promise/rpc";
import { estimateTokenCount } from "tokenx";
import { z } from "zod";
import { computeStatus } from "../../../src/engine/index.ts";
import { attachProductionContext } from "../../../src/plugin.ts";
import type { OM_RPC } from "../../../src/rpc.ts";
import { statusSchema } from "../../../src/status.ts";
import { createStore, type IndexEntry } from "../../../src/store.ts";
import { indexTranscript, type RequestMessage, transcriptTape } from "../../../src/units.ts";
import { providerState, STATE_ACTIVATIONS, stateCounts } from "./state-input.ts";

const TOOL = "om_fixture";
const CITIES = ["Bergen", "Lima", "Kyoto", "Dakar", "Tallinn", "Hobart"];
const GOODS = [
  "paper samples",
  "glass tiles",
  "copper fittings",
  "blue paint",
  "wax seals",
  "woven fabric",
];
const FACTS = [
  "indigo heron",
  "silver kestrel",
  "copper crane",
  "green tern",
  "amber owl",
  "violet wren",
];
const seedSchema = z.array(
  z.object({
    user: z.string().optional(),
    groups: z.array(z.string().min(1)),
    buffer: z.boolean().optional(),
    omitEarlier: z.boolean().optional(),
    synthetic: z.boolean().optional(),
  }),
);

const sha = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const phase5Lanes = new Set(["L10", "L11", "L12", "L13", "L14", "L15"]);
const summarizer =
  /summarize the conversation above into a structured summary|Update the existing checkpoint in the conversation above/;
const purpose = (body: string) => {
  if (body.includes("You are now the reviewer for the session's goal")) return "goal";
  switch (body.match(/\bP5_(WARM|GOAL|DIRECT)\b/g)?.at(-1)) {
    case "P5_WARM":
      return "warm";
    case "P5_GOAL":
      return "goal";
    case "P5_DIRECT":
      return "direct";
  }
};
const observePrefix = (messages: readonly RequestMessage[]) => {
  const memory = messages[0]?.content[0];
  return {
    prefix:
      memory?.type === "text" && memory.text.startsWith("<observational-memory>")
        ? createHash("sha256").update(memory.text).digest("hex")
        : undefined,
    historyPrefix: sha(messages.slice(0, -1)),
  };
};

const fixtureReceipt = (messages: readonly RequestMessage[]) =>
  messages.some(
    ({ role, content }) =>
      role === "tool" &&
      content.some(
        (part) =>
          part.type === "tool-result" &&
          part.name === TOOL &&
          JSON.stringify(part.result).includes("receipt 5389"),
      ),
  );

function fixtureOutput(batch: number, count: number) {
  const fact = FACTS[batch - 1];
  const lines = Array.from({ length: count }, (_, i) => {
    const row = (batch - 1) * 370 + i + 1;
    const city = CITIES[(row * 7 + batch) % CITIES.length];
    const item = GOODS[(row * 13 + batch) % GOODS.length];
    return `Row ${row}: team in ${city} checked ${(row % 131) + 1} units of ${item}; receipt ${(row * 317) % 890_731} matches ledger ${(row * 1297) % 617_843}.`;
  });
  return [`Batch ${batch}. The only fact to remember is: ${fact}.`, ...lines].join("\n");
}

function orchestratorOutput(batch: number) {
  const lines = Array.from({ length: 1_500 }, (_, i) => {
    const row = batch * 1_500 + i;
    return `ledger:${row}|${(row * 7691) % 1000037},${(row * 547) % 970021},${(row * 3097) % 270029};state:${row % 9}!row#${(row * 173) % 140009}`;
  });
  return [`Batch ${batch}. Check the ledger only once.`, ...lines].join("\n");
}

export default {
  id: "om.live.real",
  async setup(ctx) {
    const file = process.env.OPENCODE_OM_TRACE;
    if (!file) throw new Error("Expected OPENCODE_OM_TRACE for the live run");
    const seedPath = process.env.OPENCODE_OM_LIVE_SEED;
    const seed = seedPath ? seedSchema.parse(JSON.parse(readFileSync(seedPath, "utf8"))) : [];
    const lane = process.env.OPENCODE_OM_LIVE_LANE;
    const stateLane = lane === "L19-openai" || lane === "L19-claude";
    const orchestratorLane = lane === "L20-openai" || lane === "L20-claude";
    const reflectionLane = lane === "L18" || lane === "L18b";
    if (lane === "L17" && path.basename(ctx.location.directory) === "no-om-location") return;
    const phase5 = lane !== undefined && phase5Lanes.has(lane);
    const emit = (entry: unknown) => appendFileSync(file, `${JSON.stringify(entry)}\n`);
    emit({ event: "setup", lane, pid: process.pid });
    if (lane === "L19-openai") {
      await ctx.session.hook("http.request", async ({ sessionID, kind, request }) => {
        if (kind !== "primary") return;
        emit({
          event: "state-wire",
          sessionID,
          at: Date.now(),
          ...providerState(JSON.parse(await request.clone().text())),
        });
      });
      await ctx.session.hook("experimental.ws.send", ({ sessionID, kind, frame }) => {
        if (kind !== "primary") return;
        emit({
          event: "state-wire",
          sessionID,
          at: Date.now(),
          ...providerState(JSON.parse(frame)),
        });
      });
    }
    const events = new AbortController();
    if (phase5) {
      void (async () => {
        for await (const event of ctx.event.subscribe({
          types: [
            "session.compaction.started",
            "session.compaction.ended",
            "session.compaction.failed",
            "session.compaction.delta",
          ],
          signal: events.signal,
        })) {
          emit({
            event: "compaction-event",
            type: event.type,
            sessionID: event.data.sessionID,
            location: event.location !== undefined,
          });
        }
      })().catch(() => {
        if (!events.signal.aborted) emit({ event: "compaction-feed-error" });
      });
      const purposes = new WeakMap<Request, ReturnType<typeof purpose>>();
      await ctx.session.hook("http.request", async ({ sessionID, kind, request, model }) => {
        const body = await request.clone().text();
        purposes.set(request, purpose(body));
        emit({
          event: "wire",
          sessionID,
          kind,
          model,
          transport: "http",
          summarize: summarizer.test(body),
        });
      });
      await ctx.session.hook("http.response", ({ sessionID, kind, request, response }) => {
        emit({
          event: "wire-response",
          sessionID,
          kind,
          status: response.status,
          purpose: purposes.get(request),
        });
      });
      await ctx.session.hook("experimental.ws.send", ({ sessionID, kind, model, frame }) => {
        emit({
          event: "wire",
          sessionID,
          kind,
          model,
          transport: "ws",
          summarize: summarizer.test(frame),
        });
      });
    }
    const hookScans = new AsyncLocalStorage<{ active: boolean; count: number; ms: number }>();
    const store = createStore({
      ...ctx.storage,
      async scan(options) {
        const hook = hookScans.getStore();
        if (!hook?.active || options.limit !== 2) return ctx.storage.scan(options);
        const started = performance.now();
        const page = await ctx.storage.scan(options);
        if (hook.active) {
          hook.count++;
          hook.ms += performance.now() - started;
        }
        return page;
      },
    });
    const seedSteps = new Map<string, Set<number>>();
    const hookCount = new Map<string, number>();
    const tokenMemo = new Map<string, number>();
    const timestamp = new Intl.DateTimeFormat("en-US", { timeZone: "UTC" });
    await ctx.tool.transform((editor) =>
      editor.add({
        name: TOOL,
        description: "Read one batch of the OM test ledger.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            bulk: { type: "boolean" },
            batch: { type: "integer", minimum: 1, maximum: 6 },
          },
          required: ["bulk", "batch"],
        },
        async execute(input, { sessionID, signal }) {
          const { bulk, batch } = z
            .object({ bulk: z.boolean(), batch: z.number().int().min(1).max(6) })
            .parse(input);
          if (stateLane && batch === 6 && (await ctx.session.get({ sessionID })).parentID) {
            emit({ event: "state-hold", sessionID });
            await delay(120_000, undefined, { signal });
          }
          if (orchestratorLane && !bulk && (batch === 4 || batch === 5)) {
            const { parentID } = await ctx.session.get({ sessionID });
            if (parentID) {
              const release = path.join(ctx.location.directory, `release-${batch}`);
              const deadline = Date.now() + 120_000;
              emit({ event: "orchestrator-child-hold", sessionID, parentID, batch });
              while (!existsSync(release) && Date.now() < deadline)
                await delay(100, undefined, { signal });
              if (!existsSync(release))
                throw new Error("Orchestrator fixture did not release child");
            }
          }
          if (orchestratorLane && !bulk && batch === 6) {
            const deadline = Date.now() + 60_000;
            while (Date.now() < deadline) {
              const { engine } = await store.read(sessionID);
              const ready = engine.buffered.find(({ messageTokens }) => messageTokens >= 30_000);
              if (ready) {
                emit({
                  event: "orchestrator-buffer-ready",
                  sessionID,
                  call: hookCount.get(sessionID),
                  chunkID: ready.id,
                });
                return {
                  content: `The ledger is ready. End the turn.\n${"keep the recent tail ".repeat(900)}`,
                };
              }
              await delay(100, undefined, { signal });
            }
            throw new Error("Orchestrator fixture did not finish observing the ledger");
          }
          const content = bulk
            ? orchestratorLane
              ? orchestratorOutput(batch)
              : fixtureOutput(batch, lane === "L8b" ? 24 : lane === "L8" ? 60 : 370)
            : `Batch ${batch}: ${FACTS[batch - 1]}.`;
          emit({ event: "fixture", sessionID, batch, bulk, tokens: estimateTokenCount(content) });
          return { content };
        },
      }),
    );

    if (lane === "L5c" || lane === "L7" || lane === "L7b" || lane === "L8b") {
      await ctx.session.hook("compaction", (event) => {
        const keepID = event.messages.findLast(({ role, id }) => role === "user" && id)?.id;
        if (!keepID) throw new Error("Compaction fixture has no user row to retain");
        event.result = {
          summary: "Fixture checkpoint. Earlier details are in memory.",
          metadata: { keepID },
        };
        emit({ event: "compaction", sessionID: event.sessionID, keepID });
      });
    }
    await ctx.tool.hook("execute.after", (event) => {
      if (event.status !== "completed") return;
      if (event.tool === "opencode_session_read") {
        emit({ event: "history-read", sessionID: event.sessionID, codeMode: event.codemode });
      }
      if (event.tool !== "om_recall") return;
      const result = event.result.content;
      const content =
        typeof result === "string"
          ? result
          : (result ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
      emit({
        event: "recall-result",
        sessionID: event.sessionID,
        bytes: Buffer.byteLength(content),
        tokens: estimateTokenCount(content),
        receipt: /Row 17:.*receipt 5389\b/.test(content),
        pointer: content.includes("opencode.session.read"),
      });
    });

    const subscribe: Plugin.Context["event"]["subscribe"] = (options) => {
      const source = ctx.event.subscribe(options);
      if (
        (lane !== "L5b" && lane !== "L5c" && lane !== "L18b") ||
        !options?.types?.some((type) => type === "session.revert.committed")
      )
        return source;
      return (async function* () {
        for await (const event of source) {
          if (lane === "L5c" || lane === "L18b") {
            if (event.type === "session.revert.committed")
              emit({
                event: "revert-withheld",
                sessionID: event.data.sessionID,
                to: event.data.to,
              });
            continue;
          }
          await delay(5_000, undefined, { signal: options.signal });
          emit({
            event: "revert-delivered",
            at: Date.now(),
            location: event.location !== undefined,
          });
          yield event;
          emit({ event: "revert-processed", at: Date.now() });
        }
      })();
    };

    const hook: Plugin.Context["session"]["hook"] = (name, handler, options) =>
      ctx.session.hook(
        name,
        async (event) => {
          if (!("tools" in event)) return handler(event);
          if (phase5 && name === "generate") {
            const { sessionID, messages } = event;
            const source = purpose(JSON.stringify(messages.at(-1)));
            const prefix = `om/v1/${sessionID}/r/`;
            const keysBefore = (await ctx.storage.scan({ prefix, limit: 1000 })).entries.length;
            const start = performance.now();
            await handler(event);
            const hookMs = performance.now() - start;
            const keysAfter = (await ctx.storage.scan({ prefix, limit: 1000 })).entries.length;
            emit({
              event: "generate-hook",
              sessionID,
              purpose: source,
              keysBefore,
              keysAfter,
              hookMs,
              ...observePrefix(event.messages),
            });
            return;
          }
          if (name !== "context") return handler(event);
          const { sessionID } = event;
          const raw = event.messages;
          const info = await ctx.session.get({ sessionID });
          const isChild = info.parentID !== undefined;
          const initial = await store.read(sessionID);
          const newest = raw.at(-1);
          if (stateLane && !isChild && newest?.id && newest.role === "user") {
            const id = STATE_ACTIVATIONS.find((marker) =>
              newest.content.some((part) => part.type === "text" && part.text.startsWith(marker)),
            );
            if (id && !initial.live.some((record) => record.kind === "chunk" && record.id === id)) {
              const { units } = indexTranscript(
                transcriptTape(raw),
                new Map(),
                timestamp,
                new Map(),
                {
                  observedUnitIds: initial.engine.observedUnitIds,
                  memo: tokenMemo,
                },
              );
              const selected = units.filter(
                (unit) => unit.read && !initial.engine.observedUnitIds.has(unit.id),
              );
              const unitIds = selected.map((unit) => unit.id);
              if (unitIds.length) {
                const rows = await ctx.session.context({ sessionID });
                await store.commit({
                  sessionId: sessionID,
                  anchor: newest.id,
                  seen: rows.map(({ id, type, time }): IndexEntry => [id, type, time.created]),
                  at: Date.now(),
                  change: {
                    kind: "buffer",
                    chunk: {
                      id,
                      observations: `- The fixture reached ${id}.`,
                      observationTokens: 12,
                      unitIds,
                      range: `${unitIds[0]}:${unitIds.at(-1)}`,
                      messageTokens: selected.reduce((sum, unit) => sum + unit.tokens, 0),
                    },
                  },
                });
              }
            }
          }
          const done = seedSteps.get(sessionID) ?? new Set<number>();
          seedSteps.set(sessionID, done);
          if (seed.length && !isChild && !info.fork && (!initial.nextSeq || done.size > 0)) {
            const anchor = raw.findLast(({ id }) => id !== undefined)?.id;
            if (!anchor) throw new Error("Cannot seed without a stored prompt row");
            const user = raw.findLast(({ role }) => role === "user");
            for (const [step, seedStep] of seed.entries()) {
              if (
                done.has(step) ||
                (seedStep.user &&
                  !user?.content.some(
                    (part) => part.type === "text" && part.text.includes(seedStep.user ?? ""),
                  ))
              )
                continue;
              const rows = await ctx.session.context({ sessionID });
              const ids = new Set(raw.flatMap(({ id }) => id ?? []));
              const seen = rows
                .filter(({ id }) => ids.has(id))
                .map(({ id, type, time }): IndexEntry => [id, type, time.created]);
              const earlier = seedStep.omitEarlier
                ? seen.filter(([id]) => id !== anchor).map(([id]) => id)
                : [];
              if (seedStep.omitEarlier && !earlier.length)
                throw new Error("Recall seed has no earlier raw history");
              const chunks = seedStep.groups.map((observations, i) => {
                const id = `seed${String(step + 1).padStart(2, "0")}${String(i + 1).padStart(3, "0")}`;
                return {
                  id,
                  observations,
                  observationTokens: estimateTokenCount(observations),
                  unitIds: seedStep.synthetic ? [id] : seedStep.buffer ? [anchor] : earlier,
                  range: seedStep.synthetic
                    ? `${id}a:${id}z`
                    : `${earlier[0] ?? anchor}:${earlier.at(-1) ?? anchor}`,
                  messageTokens: 1,
                };
              });
              for (const chunk of chunks) {
                await store.commit({
                  sessionId: sessionID,
                  anchor,
                  seen,
                  at: Date.now(),
                  change: { kind: "buffer", chunk },
                });
              }
              if (!seedStep.buffer)
                await store.commit({
                  sessionId: sessionID,
                  anchor,
                  at: Date.now(),
                  change: {
                    kind: "activate",
                    chunkIds: chunks.map(({ id }) => id),
                    trigger: "block",
                    visibleUnits: [],
                  },
                });
              done.add(step);
              emit({
                event: "seed",
                step,
                sessionID,
                anchor,
                tokens: chunks.reduce((sum, c) => sum + c.observationTokens, 0),
                groups: chunks.map(({ id, range, observationTokens }) => ({
                  id,
                  range,
                  observationTokens,
                })),
              });
            }
          }
          const call = (hookCount.get(sessionID) ?? 0) + 1;
          hookCount.set(sessionID, call);
          const { engine } = await store.read(sessionID);
          const rawSha = sha(raw);
          const requestSha = sha({ system: event.system, options: event.options });
          const scans = { active: true, count: 0, ms: 0 };
          const started = performance.now();
          try {
            await hookScans.run(scans, () => handler(event));
          } finally {
            scans.active = false;
          }
          const hookMs = performance.now() - started;
          if (stateLane)
            emit({
              event: "state-input",
              sessionID,
              call,
              raw: stateCounts(raw),
              shaped: stateCounts(event.messages),
              stateRole: event.messages[0]?.role,
              ...observePrefix(event.messages),
            });
          const { units } = indexTranscript(transcriptTape(raw), new Map(), timestamp, new Map(), {
            observedUnitIds: engine.observedUnitIds,
            memo: tokenMemo,
          });
          const { engine: projected } = await store.read(sessionID);
          if (isChild && lane === "L9-off") emit({ sessionID, lane: "child" });
          const tail = orchestratorLane ? raw.findLast(({ id }) => id !== undefined) : undefined;
          emit({
            event: "hook",
            sessionID,
            call,
            hookMs,
            cursorScans: scans.count,
            cursorScanMs: scans.ms,
            ...observePrefix(event.messages),
            ...(tail?.metadata?.source === "subagent" && {
              backgroundChild: tail.metadata.childID,
            }),
            checkpoint: raw.some(({ content }) =>
              content.some(
                (part) => part.type === "text" && part.text.includes("<conversation-checkpoint>"),
              ),
            ),
            pendingTokens: computeStatus(units, engine).pendingTokens,
            activeTokens: engine.observationTokens,
            buffered: projected.buffered.length,
            child: isChild,
            tools: Object.keys(event.tools).sort(),
            rawSha,
            projectedSha: sha(event.messages),
            requestSha,
            projectedRequestSha: sha({ system: event.system, options: event.options }),
            fixtureVisible: fixtureReceipt(raw),
            fixtureProjected: fixtureReceipt(event.messages),
          });
        },
        options,
      );

    if (lane === "L9-off") {
      await hook("context", () => {});
      return;
    }

    const text: Plugin.Context["experimental"]["generate"]["text"] = async (request, options) => {
      const { model, prompt } = request;
      const ref =
        model && `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`;
      const reflectorInput = prompt.indexOf("## OBSERVATIONS TO REFLECT ON");
      const kind = reflectorInput === -1 ? "observe" : "reflect";
      if (reflectionLane && kind === "reflect")
        emit({
          event: "reflect-start",
          model: ref,
          inputSha: createHash("sha256").update(prompt.slice(reflectorInput)).digest("hex"),
        });
      const started = performance.now();
      try {
        const result = await ctx.experimental.generate.text(request, options);
        emit({
          event: "generate",
          model: ref,
          kind,
          ok: true,
          ms: performance.now() - started,
          promptTokens: estimateTokenCount(prompt),
          outputTokens: estimateTokenCount(result.text),
        });
        return result;
      } catch (error) {
        const tag = error && typeof error === "object" && "_tag" in error ? error._tag : undefined;
        emit({
          event: "generate",
          model: ref,
          kind,
          ok: false,
          tag,
          ms: performance.now() - started,
        });
        throw error;
      }
    };
    const rpc =
      lane === "L17"
        ? new Proxy(ctx.rpc, {
            get(target, key, receiver) {
              if (key !== "register") return Reflect.get(target, key, receiver);
              return async (definition: typeof OM_RPC, handlers: RpcHandlers<typeof OM_RPC>) => {
                const registration = await target.register(definition, {
                  ...handlers,
                  async observations(input, context) {
                    if (existsSync(path.join(path.dirname(file), "observations.fail"))) {
                      emit({ event: "observations-rejected", sessionID: input.sessionID });
                      throw new Error("Observations unavailable for the live fixture");
                    }
                    const delayed = path.join(path.dirname(file), "delayed-status.json");
                    if (existsSync(delayed)) {
                      const status = statusSchema.parse(JSON.parse(readFileSync(delayed, "utf8")));
                      await registration.events.emit("changed", {
                        sessionID: status.sessionID,
                        status,
                      });
                      emit({
                        event: "delayed-status-emitted",
                        sessionID: status.sessionID,
                        directory: ctx.location.directory,
                      });
                    }
                    return handlers.observations(input, context);
                  },
                });
                return registration;
              };
            },
          })
        : ctx.rpc;
    const om = await attachProductionContext(
      {
        ...ctx,
        rpc,
        event: { ...ctx.event, subscribe },
        model: stateLane
          ? {
              ...ctx.model,
              async list(input) {
                const result = await ctx.model.list(input);
                return {
                  ...result,
                  data: result.data.map((model) => ({
                    ...model,
                    settings: {
                      ...model.settings,
                      cache: { ...model.settings?.cache, ttl: "1ms" },
                    },
                  })),
                };
              },
            }
          : ctx.model,
        session: { ...ctx.session, hook },
        experimental: { ...ctx.experimental, generate: { ...ctx.experimental.generate, text } },
      },
      {
        timeZone: "UTC",
        trace: emit,
        store: {
          ...store,
          async commit(input, onReload) {
            const before = store.records(input.sessionId).length;
            const snapshot = await store.commit(input, onReload);
            const call = hookCount.get(input.sessionId);
            for (const record of store.records(input.sessionId).slice(before)) {
              emit({
                event: "record",
                sessionID: input.sessionId,
                call,
                record,
                ...(reflectionLane && { activeTokens: snapshot.engine.observationTokens }),
              });
            }
            return snapshot;
          },
        },
      },
    );
    return () => {
      events.abort();
      return om.dispose();
    };
  },
} satisfies Plugin.Plugin;
