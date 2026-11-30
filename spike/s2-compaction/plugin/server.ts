import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { Plugin } from "@opencode/plugin";

type SessionHooks = Parameters<Plugin.Plugin["setup"]>[0]["session"];
type ContextEvent = Parameters<Parameters<SessionHooks["hook"]>[1]>[0];
type RequestEvent = Extract<ContextEvent, { messages: unknown }>;

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const parts = (event: RequestEvent) =>
  event.messages.map(({ id, role, content }) => ({
    id,
    role,
    parts: content.map((part) => (part.type === "text" ? part : { type: part.type })),
  }));

const plugin: Plugin.Plugin = {
  id: "om-spike.s2",
  setup: async (ctx) => {
    const out = process.env.OM_S2_TRACE;
    if (!out) throw new Error("OM_S2_TRACE is required");
    const log = (kind: string, event: { sessionID: string }, data: object) =>
      appendFileSync(out, `${JSON.stringify({ kind, at: Date.now(), ...event, ...data })}\n`);
    const history = (event: RequestEvent) => ({
      messages: parts(event),
      system: event.system.map(({ text }) => ({
        hash: hash(text),
        chars: text.length,
        instruction: text.match(/\bS2_INSTRUCTIONS_(?:V1|V2)\b/)?.[0],
      })),
    });
    const result = new Map<string, number>();

    await ctx.session.hook("context", (event) => {
      log("context", { sessionID: event.sessionID }, { model: event.model, ...history(event) });
    });
    await ctx.session.hook("compaction", (event) => {
      const seen = (result.get(event.sessionID) ?? 0) + 1;
      result.set(event.sessionID, seen);
      const keepID = event.messages.find(
        (message) =>
          message.role === "user" &&
          message.content.some((part) => part.type === "text" && /^S2_KEEP\b/.test(part.text)),
      )?.id;
      const summary = `OM-S2 pointer ${seen}`;
      if (keepID) event.result = { summary, metadata: { keepID } };
      log(
        "compaction",
        { sessionID: event.sessionID },
        {
          model: event.model,
          ...history(event),
          supplied: event.result,
        },
      );
      if (!keepID) throw new Error("S2 custom keep user not found");
    });
    await ctx.session.hook("http.request", async (event) => {
      const body = await event.request.clone().arrayBuffer();
      log(
        "http.request",
        { sessionID: event.sessionID },
        {
          requestKind: event.kind,
          method: event.request.method,
          url: event.request.url,
          bytes: body.byteLength,
        },
      );
    });
    await ctx.session.hook("experimental.ws.handshake", (event) => {
      log(
        "ws.handshake",
        { sessionID: event.sessionID },
        {
          requestKind: event.kind,
          url: event.url,
        },
      );
    });
    await ctx.session.hook("experimental.ws.send", (event) => {
      log(
        "ws.send",
        { sessionID: event.sessionID },
        {
          requestKind: event.kind,
          bytes: Buffer.byteLength(event.frame),
        },
      );
    });
  },
};

export default plugin;
