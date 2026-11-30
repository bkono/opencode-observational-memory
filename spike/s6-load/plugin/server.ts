import { appendFileSync } from "node:fs";
import type { Plugin } from "@opencode/plugin";
import { bulk, marker, tool } from "./fixture.ts";

type Anchor = { callID: string; at: number };
const omitted = { type: "text", value: "fixture result omitted" } satisfies {
  type: "text";
  value: string;
};

export default {
  id: "om-spike.s6",
  async setup(ctx) {
    const file = process.env.OM_S6_HOOKS;
    if (!file) throw new Error("OM_S6_HOOKS is required");
    const anchors = new Map<string, Anchor>();

    await ctx.tool.transform((tools) =>
      tools.add({
        name: tool,
        description: "Return fixture history text or a short timing marker.",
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
          return { content: input.bulk === true ? bulk : marker };
        },
      }),
    );
    await ctx.tool.hook("execute.after", (event) => {
      const at = performance.now();
      if (event.tool !== tool) return;
      if (event.status === "error") throw new Error(`Fixture tool failed: ${event.error.message}`);
      const { content } = event.result;
      const part = typeof content !== "string" && content?.length === 1 ? content[0] : undefined;
      if (content === marker || (part?.type === "text" && part.text === marker)) {
        anchors.set(event.sessionID, { callID: event.id, at });
      }
    });
    await ctx.session.hook("context", async (event) => {
      const entered = performance.now();
      const anchor = anchors.get(event.sessionID);
      const rawMessages = event.messages;
      event.messages = rawMessages.slice(-2).map((message) =>
        message.role !== "tool"
          ? message
          : {
              ...message,
              content: message.content.map((part) =>
                part.name === tool && part.result.type === "text" && part.result.value === bulk
                  ? { ...part, result: omitted }
                  : part,
              ),
            },
      );
      if (!anchor) return;
      anchors.delete(event.sessionID);
      const tail = rawMessages.at(-1);
      if (tail?.role !== "tool" || !tail.content.some((part) => part.id === anchor.callID)) {
        throw new Error("Next context hook did not include the marker result");
      }
      const apiStarted = performance.now();
      const rows = await ctx.session.context({ sessionID: event.sessionID });
      const apiMs = performance.now() - apiStarted;
      const bulkResults = rawMessages.reduce(
        (count, message) =>
          count +
          (message.role === "tool"
            ? message.content.filter(
                (part) =>
                  part.name === tool &&
                  part.result.type === "text" &&
                  typeof part.result.value === "string" &&
                  part.result.value.length === bulk.length,
              ).length
            : 0),
        0,
      );
      appendFileSync(
        file,
        `${JSON.stringify({
          sessionID: event.sessionID,
          callID: anchor.callID,
          afterAt: anchor.at,
          enteredAt: entered,
          gapMs: entered - anchor.at,
          apiMs,
          apiMessages: rows.length,
          rawMessages: rawMessages.length,
          bulkResults,
          projectedMessages: event.messages.length,
        })}\n`,
      );
    });
  },
} satisfies Plugin.Plugin;
