import { appendFileSync } from "node:fs";
import type { Plugin } from "@opencode/plugin";

export default {
  id: "om.phase2-smoke.capture",
  async setup(ctx) {
    const file = process.env.OPENCODE_OM_SMOKE_CAPTURE;
    if (!file) throw new Error("OPENCODE_OM_SMOKE_CAPTURE is required");
    await ctx.session.hook("http.request", async (event) => {
      if (event.kind === "primary") {
        const body = await event.request.clone().text();
        appendFileSync(file, `${JSON.stringify({ sessionID: event.sessionID, body })}\n`);
      }
    });
  },
} satisfies Plugin.Plugin;
