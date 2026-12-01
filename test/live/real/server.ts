import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import type { Plugin } from "@opencode/plugin";
import { estimateTokenCount } from "tokenx";
import { z } from "zod";
import { computeStatus } from "../../../src/engine/index.ts";
import { attachProductionContext } from "../../../src/plugin.ts";
import { createMemoryStore } from "../../../src/store.ts";
import { indexTranscript, transcriptTape } from "../../../src/units.ts";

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
const seedSchema = z.array(z.string().min(1));

function fixtureOutput(batch: number) {
  const fact = FACTS[batch - 1];
  const lines = Array.from({ length: 370 }, (_, i) => {
    const row = (batch - 1) * 370 + i + 1;
    const city = CITIES[(row * 7 + batch) % CITIES.length];
    const item = GOODS[(row * 13 + batch) % GOODS.length];
    return `Row ${row}: team in ${city} checked ${(row % 131) + 1} units of ${item}; receipt ${(row * 317) % 890_731} matches ledger ${(row * 1297) % 617_843}.`;
  });
  return [`Batch ${batch}. The only fact to remember is: ${fact}.`, ...lines].join("\n");
}

export default {
  id: "om.phase3.real",
  async setup(ctx) {
    const file = process.env.OPENCODE_OM_TRACE;
    if (!file) throw new Error("Expected OPENCODE_OM_TRACE for the live run");
    const seedPath = process.env.OPENCODE_OM_LIVE_SEED;
    const seed = seedPath ? seedSchema.parse(JSON.parse(readFileSync(seedPath, "utf8"))) : [];
    const emit = (entry: unknown) => appendFileSync(file, `${JSON.stringify(entry)}\n`);
    const store = createMemoryStore();
    const seedDone = new Set<string>();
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
        async execute(input) {
          const { bulk, batch } = z
            .object({ bulk: z.boolean(), batch: z.number().int().min(1).max(6) })
            .parse(input);
          const content = bulk ? fixtureOutput(batch) : `Batch ${batch}: ${FACTS[batch - 1]}.`;
          emit({ event: "fixture", batch, bulk, tokens: estimateTokenCount(content) });
          return { content };
        },
      }),
    );

    const hook: Plugin.Context["session"]["hook"] = (name, handler, options) =>
      ctx.session.hook(
        name,
        async (event) => {
          if (name !== "context" || !("messages" in event)) return handler(event);
          const { sessionID } = event;
          const raw = event.messages;
          if (seed.length && !seedDone.has(sessionID)) {
            const anchor = raw.findLast(({ id }) => id !== undefined)?.id;
            if (!anchor) throw new Error("Cannot seed without a stored prompt row");
            const chunks = seed.map((observations, i) => {
              const endpoint = `seed${String(i + 1).padStart(3, "0")}`;
              return {
                id: endpoint,
                observations,
                observationTokens: estimateTokenCount(observations),
                unitIds: [endpoint],
                range: `${endpoint}a:${endpoint}z`,
                messageTokens: 1,
              };
            });
            for (const chunk of chunks) {
              await store.commit({
                sessionId: sessionID,
                anchor,
                at: Date.now(),
                change: { kind: "buffer", chunk },
              });
            }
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
            seedDone.add(sessionID);
            emit({
              event: "seed",
              sessionID,
              tokens: chunks.reduce((sum, c) => sum + c.observationTokens, 0),
              groups: chunks.map(({ id, range, observationTokens }) => ({
                id,
                range,
                observationTokens,
              })),
            });
          }
          const call = (hookCount.get(sessionID) ?? 0) + 1;
          hookCount.set(sessionID, call);
          const { engine } = await store.read(sessionID);
          const started = performance.now();
          await handler(event);
          const hookMs = performance.now() - started;
          const { units } = indexTranscript(transcriptTape(raw), new Map(), timestamp, new Map(), {
            observedUnitIds: engine.observedUnitIds,
            memo: tokenMemo,
          });
          const memory = event.messages[0]?.content[0];
          const prefix =
            memory?.type === "text" && memory.text.startsWith("<observational-memory>")
              ? createHash("sha256").update(memory.text).digest("hex")
              : undefined;
          emit({
            event: "hook",
            sessionID,
            call,
            hookMs,
            prefix,
            pendingTokens: computeStatus(units, engine).pendingTokens,
            activeTokens: engine.observationTokens,
          });
        },
        options,
      );

    const text: Plugin.Context["experimental"]["generate"]["text"] = async (request, options) => {
      const { model, prompt } = request;
      const ref =
        model && `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`;
      const kind = prompt.includes("## OBSERVATIONS TO REFLECT ON") ? "reflect" : "observe";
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
    const om = await attachProductionContext(
      {
        ...ctx,
        session: { ...ctx.session, hook },
        experimental: { ...ctx.experimental, generate: { ...ctx.experimental.generate, text } },
      },
      {
        timeZone: "UTC",
        trace: emit,
        store: {
          read: store.read,
          async commit(input) {
            const before = store.records(input.sessionId).length;
            const snapshot = await store.commit(input);
            const call = hookCount.get(input.sessionId);
            for (const record of store.records(input.sessionId).slice(before)) {
              emit({ event: "record", sessionID: input.sessionId, call, record });
            }
            return snapshot;
          },
        },
      },
    );
    return om.dispose;
  },
} satisfies Plugin.Plugin;
