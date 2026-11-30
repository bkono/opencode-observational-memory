import { appendFileSync, existsSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { Plugin } from "@opencode/plugin";

export default Plugin.define({
  id: "om-spike.s4",
  async setup(ctx) {
    const file = process.env.OM_S4_LOG;
    const release = process.env.OM_S4_RELEASE;
    if (!file || !release) throw new Error("missing S4 evidence paths");
    const instance = ctx.location.directory;
    const log = (kind: string, data: object) =>
      appendFileSync(file, `${JSON.stringify({ at: Date.now(), instance, kind, ...data })}\n`);
    await ctx.session.hook("fork", async (payload) => {
      log("fork.enter", { payload });
      const [info, context] = await Promise.all([
        ctx.session.get(payload),
        ctx.session.context(payload),
      ]);
      if (!info.fork) throw new Error("fork hook session has no fork metadata");
      const sourceContext = await ctx.session.context({ sessionID: info.fork.sessionID });
      log("fork.read", { payload, info, context, sourceContext });
    });
    await ctx.session.hook("compaction", (event) => {
      event.result = { summary: "S4 fixture checkpoint" };
      log("compaction", { sessionID: event.sessionID, model: event.model, result: event.result });
    });
    await ctx.session.hook("context", async ({ sessionID, model, messages }) => {
      const context = await ctx.session.context({ sessionID });
      log("context", { sessionID, model, messages, context });
    });
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "s4_hold",
        description: "Return the word READY. Only call this when the user explicitly requests it.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { codemode: false },
        async execute(_input, { sessionID, signal }) {
          log("tool.waiting", { sessionID });
          const deadline = Date.now() + 30_000;
          while (!existsSync(release)) {
            if (Date.now() > deadline) throw new Error("S4 tool release timed out");
            await setTimeout(25, undefined, { signal });
          }
          return { content: "READY" };
        },
      });
    });
    const controller = new AbortController();
    const events = ctx.event.subscribe({
      signal: controller.signal,
      types: [
        "session.created",
        "session.forked",
        "session.execution.succeeded",
        "session.revert.staged",
        "session.revert.cleared",
        "session.revert.committed",
      ],
    });
    void (async () => {
      for await (const event of events) {
        log("event", { event });
        if (event.type.startsWith("session.revert.")) {
          const sessionID = event.data.sessionID;
          const context = await ctx.session.context({ sessionID });
          log("revert.read", { eventID: event.id, sessionID, context });
        }
      }
    })().catch((error: unknown) => log("error", { error: String(error) }));
    log("setup", { plugin: ctx.app.version });
    return () => controller.abort();
  },
});
