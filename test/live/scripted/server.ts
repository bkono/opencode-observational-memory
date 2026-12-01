import { appendFileSync } from "node:fs";
import type { Plugin } from "@opencode/plugin";
import { computeStatus } from "../../../src/engine/index.ts";
import { attachContext } from "../../../src/plugin.ts";
import { createMemoryStore } from "../../../src/store.ts";
import { indexTranscript, transcriptTape } from "../../../src/units.ts";
import { BULK_TOKENS, OBSERVATIONS, PROMPT, TOOL } from "../scenario.ts";

export default {
  id: "om.phase2-smoke.scripted",
  async setup(ctx) {
    const file = process.env.OPENCODE_OM_TRACE;
    const lane = process.env.OPENCODE_OM_SMOKE_LANE;
    if (!file || (lane !== "active" && lane !== "hung")) {
      throw new Error("Expected a trace path and an active or hung smoke lane");
    }
    await ctx.tool.transform((tools) =>
      tools.add({
        name: TOOL,
        description: "Return a fixture tool result.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: { bulk: { type: "boolean" } },
          required: ["bulk"],
        },
        async execute(input) {
          if (typeof input !== "object" || input === null || !("bulk" in input)) {
            throw new Error("Expected the fixture bulk selector");
          }
          return { content: input.bulk === true ? " data".repeat(BULK_TOKENS) : "short result" };
        },
      }),
    );

    const store = createMemoryStore();
    const timestamp = new Intl.DateTimeFormat("en-US", { timeZone: "UTC" });
    const memo = new Map();
    const observerCalls: string[] = [];
    const hook: Plugin.Context["session"]["hook"] = (name, handler, options) =>
      ctx.session.hook(
        name,
        async (event) => {
          if (name !== "context" || !("messages" in event)) return handler(event);
          const raw = event.messages;
          const started = performance.now();
          await handler(event);
          const hookMs = performance.now() - started;
          const records = store.records(event.sessionID);
          const { engine } = await store.read(event.sessionID);
          const { units } = indexTranscript(transcriptTape(raw), new Map(), timestamp, new Map(), {
            observedUnitIds: engine.observedUnitIds,
            memo,
          });
          appendFileSync(
            file,
            `${JSON.stringify({
              sessionID: event.sessionID,
              hookMs,
              pendingTokens: computeStatus(units, engine).pendingTokens,
              observerCalls,
              rawIds: raw.flatMap(({ id }) => id ?? []),
              projectedIds: event.messages.flatMap(({ id }) => id ?? []),
              requestId: raw.find(
                (message) =>
                  message.role === "user" &&
                  message.content.some((part) => part.type === "text" && part.text === PROMPT),
              )?.id,
              ownedCalls: raw.flatMap((message) =>
                message.role === "assistant" && message.id
                  ? [
                      [
                        message.id,
                        message.content.flatMap((p) => (p.type === "tool-call" ? p.id : [])),
                      ],
                    ]
                  : [],
              ),
              memory:
                event.messages[0]?.role === "user" && !event.messages[0].id
                  ? event.messages[0]
                  : undefined,
              observedIds: [...engine.observedUnitIds],
              activationCount: records.filter(({ kind }) => kind === "activation").length,
            })}\n`,
          );
        },
        options,
      );
    const om = await attachContext(
      { session: { ...ctx.session, hook }, model: ctx.model },
      {
        store,
        timeZone: "UTC",
        observer: {
          available: () => true,
          run({ mode }) {
            observerCalls.push(mode);
            return lane === "hung"
              ? new Promise(() => {})
              : Promise.resolve({
                  observations: OBSERVATIONS,
                  observationTokens: 10,
                  model: "fixture/observer",
                  attempts: [],
                });
          },
        },
      },
    );
    return om.dispose;
  },
} satisfies Plugin.Plugin;
