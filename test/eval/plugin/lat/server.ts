import type { Plugin } from "@opencode/plugin";
import type { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";
import { isSessionID } from "../../../../src/host.ts";

const definition = {
  id: "opencode-om.eval.row-facts",
  methods: {
    measure: {
      input: z.object({ sessionID: z.string() }),
      output: z.object({
        ms: z.number(),
        rows: z.number(),
        attachments: z.number(),
        attachmentBytes: z.number(),
        jsonBytes: z.number(),
      }),
    },
  },
  events: {},
} as const satisfies Rpc.PortableDefinition;

export default {
  id: definition.id,
  async setup(ctx) {
    const handle = await ctx.rpc.register(definition, {
      async measure({ sessionID }) {
        if (!isSessionID(sessionID)) throw new Error("Invalid latency sample session ID");
        const start = performance.now();
        const rows = await ctx.session.context({ sessionID });
        const ms = performance.now() - start;
        let attachments = 0;
        let attachmentBytes = 0;
        for (const row of rows) {
          if (row.type === "user") {
            for (const file of row.files ?? []) {
              attachments++;
              attachmentBytes += Buffer.byteLength(file.data, "base64");
            }
          } else if (row.type === "assistant") {
            for (const part of row.content) {
              if (part.type !== "tool" || !("content" in part.state)) continue;
              for (const content of part.state.content ?? []) {
                if (content.type !== "file") continue;
                attachments++;
                const data = /^data:.*;base64,(.*)$/.exec(content.uri)?.[1];
                if (data !== undefined) attachmentBytes += Buffer.byteLength(data, "base64");
              }
            }
          }
        }
        return {
          ms,
          rows: rows.length,
          attachments,
          attachmentBytes,
          jsonBytes: Buffer.byteLength(JSON.stringify(rows)),
        };
      },
    });
    return handle.dispose;
  },
} satisfies Plugin.Plugin;
