import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "@opencode/plugin";

type Phase = "pre" | "post";

function sha(value: unknown) {
  const json = JSON.stringify(value, (_key, item: unknown) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
  });
  return createHash("sha256").update(json).digest("hex");
}

function jsonOrText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function capture(phase: Phase): Plugin.Plugin {
  return {
    id: `opencode-om.eval.capture-${phase}`,
    async setup(ctx) {
      const dir = process.env.OPENCODE_OM_EVAL_CAPTURE_DIR;
      if (!dir) throw new Error("Set OPENCODE_OM_EVAL_CAPTURE_DIR to capture eval evidence");
      const emit = (file: string, fields: object) =>
        appendFileSync(
          join(dir, `${file}.jsonl`),
          `${JSON.stringify({ at: Date.now(), ...fields })}\n`,
          { mode: 0o600 },
        );
      const calls = new Map<string, number>();
      await ctx.session.hook(
        "context",
        ({ sessionID, model, agent, system, messages, options, tools }) => {
          const call = (calls.get(sessionID) ?? 0) + 1;
          calls.set(sessionID, call);
          emit(`context-${phase}`, {
            sessionID,
            model,
            agent,
            call,
            sha: sha({ system, messages, options, tools }),
            messageHashes: messages.map(sha),
            systemSha: sha(system),
            toolsSha: sha(tools),
            toolNames: Object.keys(tools).sort(),
          });
        },
      );
      if (phase === "pre") return;
      await ctx.session.hook("model.request", ({ sessionID, model, kind, agent }) => {
        emit("model-requests", { sessionID, model, kind, agent, call: calls.get(sessionID) });
      });
      const openai = { providerID: "openai" };
      await ctx.session.hook(
        "http.request",
        async ({ sessionID, model, kind, request }) => {
          if (!request.body) return;
          emit("wire", {
            sessionID,
            model,
            kind,
            call: calls.get(sessionID),
            transport: "http",
            body: jsonOrText(await request.clone().text()),
          });
        },
        openai,
      );
      await ctx.session.hook(
        "experimental.ws.send",
        ({ sessionID, model, kind, frame }) => {
          emit("wire", {
            sessionID,
            model,
            kind,
            call: calls.get(sessionID),
            transport: "ws",
            body: jsonOrText(frame),
          });
        },
        openai,
      );
      await ctx.session.hook(
        "experimental.ws.receive",
        ({ sessionID, model, kind, frame }) => {
          const body = jsonOrText(frame);
          if (!body || typeof body !== "object" || !("type" in body)) return;
          if (body.type === "response.output_item.done" || body.type === "response.completed") {
            emit("wire-receive", { sessionID, model, kind, call: calls.get(sessionID), body });
          }
        },
        openai,
      );
    },
  };
}
