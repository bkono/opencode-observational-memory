// S1 spike plugin (throwaway). Logs every primary request and, for sessions listed in the control
// file, replaces the history before a cut with an OM block placed per arm:
//   off     - no change (full raw history)
//   system  - block appended as the last system part; on claude-agent also appended to
//             options.claudeCodeInstructions, the only system text that provider reads (F21)
//   message - block as the first user message of the kept tail
// Both OM arms put the continuation reminder in the same user message at the head of the tail, so
// the only difference between them is where the block lives.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

// `cutUser` is the 0-based ordinal of the first kept user message: forks renumber message ids (F11),
// so trial forks address the cut by position.
type Ctrl = {
  arm: "off" | "system" | "message";
  cut?: string;
  cutUser?: number;
  block?: string;
  reminder?: string;
};

const isForkNotice = (m: { id?: string }) => m.id?.startsWith("msg_fork_notice_") === true;

const OUT = process.env.OM_SPIKE_OUT ?? "/tmp/om-spike";
const CTRL = process.env.OM_SPIKE_CTRL;
mkdirSync(OUT, { recursive: true });

const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

const CTRL_DIR = process.env.OM_SPIKE_CTRL_DIR;

const control = (sessionID: string): Ctrl | undefined => {
  if (CTRL_DIR) {
    try {
      return JSON.parse(readFileSync(path.join(CTRL_DIR, `${sessionID}.json`), "utf8")) as Ctrl;
    } catch {
      return undefined;
    }
  }
  if (!CTRL) return undefined;
  try {
    return (JSON.parse(readFileSync(CTRL, "utf8")) as Record<string, Ctrl>)[sessionID];
  } catch {
    return undefined;
  }
};

const counters = new Map<string, number>();
const next = (key: string) => {
  const n = (counters.get(key) ?? 0) + 1;
  counters.set(key, n);
  return n;
};

// biome-ignore lint/suspicious/noExplicitAny: spike reads untyped hook payloads
type Any = any;

const summarize = (messages: Any[]) =>
  messages.map((m) => ({
    role: m.role,
    id: m.id,
    parts: (Array.isArray(m.content) ? m.content : [m.content]).map(
      (p: Any) => p?.type ?? typeof p,
    ),
    chars: JSON.stringify(m.content ?? "").length,
  }));

const project = (event: Any, ctrl: Ctrl) => {
  // Trial forks carry a model-visible fork notice; every arm drops it so the trial setup is invisible.
  const notices = event.messages.filter(isForkNotice).length;
  event.messages = event.messages.filter((m: Any) => !isForkNotice(m));
  if (ctrl.arm === "off" || (!ctrl.cut && ctrl.cutUser === undefined) || !ctrl.block)
    return { applied: "off", notices };
  const users = event.messages
    .map((m: Any, i: number) => (m.role === "user" ? i : -1))
    .filter((i: number) => i >= 0);
  const cutIndex = ctrl.cut
    ? event.messages.findIndex((m: Any) => m.id === ctrl.cut)
    : (users[ctrl.cutUser ?? -1] ?? -1);
  if (cutIndex < 0) return { applied: "cut-missing" };
  const head = event.messages.slice(0, cutIndex);
  // Messages that are not units (instruction updates, goal reminder) are never dropped (B40).
  const carried = head.filter((m: Any) => m.role === "system");
  const tail = event.messages.slice(cutIndex);
  const lead: Any[] = [];
  if (ctrl.arm === "message") lead.push({ type: "text", text: ctrl.block });
  lead.push({ type: "text", text: ctrl.reminder ?? "" });
  event.messages = [...carried, { role: "user", content: lead }, ...tail];
  if (ctrl.arm === "system") {
    event.system = [...event.system, { type: "text", text: ctrl.block }];
    if (typeof event.options?.claudeCodeInstructions === "string") {
      event.options.claudeCodeInstructions = `${event.options.claudeCodeInstructions}\n\n${ctrl.block}`;
    } else if (event.model?.providerID === "claude-agent") {
      event.options.claudeCodeInstructions = ctrl.block;
    }
  }
  return {
    applied: ctrl.arm,
    dropped: head.length - carried.length,
    carried: carried.length,
    notices,
  };
};

export default {
  id: "om-spike.s1",
  setup: async (ctx: Any) => {
    await ctx.session.hook("context", (event: Any) => {
      try {
        const ctrl = control(event.sessionID);
        const before = summarize(event.messages);
        const applied = ctrl ? project(event, ctrl) : { applied: "none" };
        const n = next(event.sessionID);
        const record = {
          n,
          at: Date.now(),
          sessionID: event.sessionID,
          agent: event.agent,
          model: event.model,
          applied,
          systemHashes: event.system.map((p: Any) => hash(p.text)),
          systemChars: event.system.map((p: Any) => p.text.length),
          instructionsHash:
            typeof event.options?.claudeCodeInstructions === "string"
              ? hash(event.options.claudeCodeInstructions)
              : undefined,
          optionKeys: Object.keys(event.options ?? {}),
          before,
          after: summarize(event.messages),
          // Full projected request, for prefix-stability checks across steps.
          request: { system: event.system, messages: event.messages, options: event.options },
        };
        appendFileSync(
          path.join(OUT, `context-${event.sessionID}.jsonl`),
          `${JSON.stringify(record)}\n`,
        );
      } catch (error) {
        appendFileSync(
          path.join(OUT, "errors.log"),
          `${String((error as Error)?.stack ?? error)}\n`,
        );
      }
    });
    await ctx.session.hook("http.request", async (event: Any) => {
      try {
        const body = await event.request.clone().text();
        const n = next(`http:${event.sessionID}`);
        writeFileSync(
          path.join(OUT, `http-${event.sessionID}-${String(n).padStart(4, "0")}.json`),
          JSON.stringify({ at: Date.now(), url: event.request.url, kind: event.kind, body }),
        );
      } catch (error) {
        appendFileSync(
          path.join(OUT, "errors.log"),
          `${String((error as Error)?.stack ?? error)}\n`,
        );
      }
    });
  },
};
