import { appendFileSync } from "node:fs";
import type { Plugin } from "@opencode/plugin";

type Context = Parameters<Plugin.Plugin["setup"]>[0];
type RequestEvent = Parameters<Parameters<Context["session"]["hook"]>[1]>[0];
type Messages = Extract<RequestEvent, { messages: unknown }>["messages"];

const describe = (messages: Messages) =>
  messages.map(({ id, role, content }) => ({ id, role, content }));
const containsText = (message: Messages[number], needle: string) =>
  message.content.some((part) => part.type === "text" && part.text.includes(needle));
const NATIVE_RESULT_CAP = 4;

const plugin: Plugin.Plugin = {
  id: "om-spike.s7",
  setup: async (ctx) => {
    const file = process.env.OM_S7_TRACE;
    if (!file) throw new Error("OM_S7_TRACE is required");
    const bounded = ["C4", "C7"].includes(process.env.OM_S7_CASE ?? "");
    const log = (kind: string, sessionID: string, data: object) =>
      appendFileSync(file, `${JSON.stringify({ kind, sessionID, at: Date.now(), ...data })}\n`);
    const counts = new Map<string, number>();

    await ctx.tool.transform((editor) =>
      editor.add({
        name: "s7_fixture",
        description: "Return the S7 fixture receipt without performing any work.",
        options: { codemode: false },
        input: { type: "object", properties: {} },
        async execute(_input, { sessionID }) {
          log("tool", sessionID, { receipt: "S7_TOOL_RESULT" });
          return { content: "S7_TOOL_RESULT" };
        },
      }),
    );
    await ctx.session.hook("title", (event) => {
      event.result = "S7 native probe";
    });
    await ctx.session.hook("context", (event) => {
      log("context", event.sessionID, {
        model: event.model,
        messages: describe(event.messages),
        checkpoint: event.messages.some((message) =>
          containsText(message, "<conversation-checkpoint>"),
        ),
        requestAsUser: event.messages.some(
          (message) => message.role === "user" && containsText(message, "S7_REQ"),
        ),
      });
    });
    await ctx.session.hook("compaction", async (event) => {
      const n = (counts.get(event.sessionID) ?? 0) + 1;
      counts.set(event.sessionID, n);
      const rows = await ctx.session.context({ sessionID: event.sessionID });
      const running = rows
        .filter((row) => row.type === "compaction" && row.status === "running")
        .map(({ id, reason }) => ({ id, reason }));
      const keepIndex = event.messages.findIndex(
        (message) => message.role === "user" && containsText(message, "S7_KEEP"),
      );
      const keepID = event.messages[keepIndex]?.id;
      const window = event.messages
        .slice(keepIndex)
        .filter(({ id, role }) => id || role !== "system");
      const capped = bounded && n > NATIVE_RESULT_CAP;
      log("compaction", event.sessionID, {
        n,
        model: event.model,
        running,
        rows: rows.map(({ id, type }) => ({ id, type })),
        messages: describe(event.messages),
        keepID,
        window: keepID && !capped ? describe(window) : undefined,
        capped,
      });
      if (capped) {
        await new Promise(() => {});
        return;
      }
      if (!keepID) throw new Error("S7_KEEP row is missing");
      event.result = {
        summary: `S7 ${n}`,
        native: { messages: window },
        metadata: { keepID, s7: n },
      };
    });
    await ctx.session.hook("http.request", async (event) => {
      const raw = await event.request.clone().text();
      log("http.request", event.sessionID, {
        model: event.model,
        requestKind: event.kind,
        destination: new URL(event.request.url).origin,
        body: raw && JSON.parse(raw),
      });
    });
    await ctx.session.hook("http.response", (event) => {
      log("http.response", event.sessionID, {
        model: event.model,
        requestKind: event.kind,
        status: event.response.status,
      });
    });
    await ctx.session.hook("experimental.ws.send", (event) => {
      log("ws.send", event.sessionID, {
        requestKind: event.kind,
        model: event.model,
        body: JSON.parse(event.frame),
      });
    });
  },
};

export default plugin;
