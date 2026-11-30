// D9 A/B, phase 2: one observer pass per seed lane over the head (turns 1-3), rendered into the OM
// block every arm of that lane receives. Uses the Mastra prompts as vendored in Pi OM v2 (same text as
// @mastra/memory@1.41.0) so the block is what OM would really inject. Run with tsx.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { getEncoding } from "js-tiktoken";

const PI =
  process.env.PI_OM_SRC ??
  `${process.env.HOME}/src/github.com/bkono/sbd-pi-extensions/packages/pi-om-extension/src`;
const prompts = await import(`${PI}/upstream/prompts.ts`);
const parse = await import(`${PI}/upstream/parse.ts`);
const groups = await import(`${PI}/upstream/observation-groups.ts`);
const dates = await import(`${PI}/upstream/date-utils.ts`);

const run = promisify(execFile);
const enc = getEncoding("o200k_base");
export const tokens = (text: string) => enc.encode(text, "all").length;

const OBSERVER = { providerID: "openai", id: "gpt-6.1-terra", variant: "medium" };
const CUT_USER = 3;
const TOOL_RESULT_MAX_CHARS = 5000 * 4;
const ARGS_MAX_CHARS = 2000;

// biome-ignore lint/suspicious/noExplicitAny: spike reads untyped stored messages
type Msg = Record<string, any>;

const date = (ms: number) =>
  new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const time = (ms: number) =>
  new Date(ms).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
const created = (m: Msg) => (typeof m.time === "number" ? m.time : (m.time?.created ?? Date.now()));
const cap = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max)}… [${text.length} chars]`;

/** OpenCode stored messages to the observer transcript, in Pi's line format. */
export function transcript(messages: Msg[]): string {
  const out: string[] = [];
  let lastDate: string | undefined;
  const push = (ms: number, title: string, body: string) => {
    if (!body) return;
    const d = date(ms);
    if (d !== lastDate) {
      out.push(`${d}:`);
      lastDate = d;
    }
    out.push(`${title} (${time(ms)}): ${body}`);
  };
  for (const m of messages) {
    const at = created(m);
    if (m.type === "user") push(at, "User", m.text ?? "");
    else if (m.type === "synthetic") push(at, "Synthetic", m.text ?? "");
    else if (m.type === "shell")
      push(at, "User Shell", `$ ${m.command}\n${m.output?.output ?? ""}`);
    else if (m.type === "assistant") {
      for (const part of m.content ?? []) {
        if (part.type === "text") push(at, "Assistant", part.text ?? "");
        else if (part.type === "tool") {
          push(
            at,
            `Tool Call ${part.name}`,
            cap(JSON.stringify(part.state?.input ?? {}), ARGS_MAX_CHARS),
          );
          const body = (part.state?.content ?? [])
            .map((c: Msg) => (c.type === "text" ? c.text : `[${c.type}]`))
            .join("\n");
          const error = part.state?.status === "error";
          push(
            at,
            `${error ? "Tool Error" : "Tool Result"} ${part.name}`,
            cap(body || "[empty result]", TOOL_RESULT_MAX_CHARS),
          );
        }
      }
    }
  }
  return out.join("\n");
}

export function observerPrompt(head: string) {
  const system = prompts.buildObserverSystemPrompt(undefined, prompts.OBSERVER_EXTRACTORS);
  const user = `## New Message History to Observe\n\n${head}\n\n---\n\n## Your Task\n\nExtract new observations from the message history above. Do not repeat observations that are already in the previous observations. Add your new observations in the format specified in your instructions.`;
  return { system, user };
}

export async function generateText(prompt: string, model = OBSERVER) {
  const started = Date.now();
  const { stdout } = await run(
    "opencode",
    ["api", "POST", "/api/experimental/generate/text", "-d", JSON.stringify({ prompt, model })],
    { maxBuffer: 64 * 1024 * 1024, timeout: 300_000 },
  );
  return { text: JSON.parse(stdout).data.text as string, ms: Date.now() - started };
}

export function renderBlock(
  observations: string,
  range: string,
  currentTask?: string,
  suggested?: string,
) {
  const grouped = groups.wrapInObservationGroup(observations, range, "0f1e2d3c4b5a6978");
  let rendered =
    groups.renderObservationGroupsForReflection(grouped, { includeReflectionKind: true }) ??
    parse.optimizeObservationsForContext(grouped);
  rendered = dates.addRelativeTimeToObservations(rendered, new Date());
  // The spike exposes no om_recall tool, so the recall instructions are left out of every arm.
  const parts = [
    `${prompts.OBSERVATION_CONTEXT_PROMPT_THREAD}\n\n${prompts.OBSERVATION_CONTEXT_INSTRUCTIONS}`,
    `<observations>\n${rendered.trim()}\n</observations>`,
  ];
  if (currentTask) parts.push(`<current-task>\n${currentTask}\n</current-task>`);
  if (suggested) parts.push(`<suggested-response>\n${suggested}\n</suggested-response>`);
  return `<observational-memory>\n${parts.join("\n\n")}\n</observational-memory>`;
}

export const REMINDER = `<system-reminder>${prompts.OBSERVATION_CONTINUATION_HINT}</system-reminder>`;

export function headOf(messages: Msg[]) {
  const chronological = [...messages].reverse();
  const users = chronological.map((m, i) => (m.type === "user" ? i : -1)).filter((i) => i >= 0);
  if (users.length !== 4) throw new Error(`expected 4 user messages, got ${users.length}`);
  const head = chronological
    .slice(0, users[CUT_USER])
    .filter((m) => ["user", "assistant", "synthetic", "shell"].includes(m.type));
  const first = head[0];
  const last = head.at(-1);
  if (!first || !last) throw new Error("empty head");
  return { head, range: `${first.id}:${last.id}` };
}

async function main(runDir: string) {
  const lanesDir = path.join(runDir, "lanes");
  const names = (await import("node:fs")).readdirSync(lanesDir);
  await Promise.all(
    names.map(async (name) => {
      const dir = path.join(lanesDir, name);
      const out = path.join(dir, "block.json");
      if (!existsSync(path.join(dir, "seed.json")) || existsSync(out)) return;
      const messages = JSON.parse(readFileSync(path.join(dir, "seed-messages.json"), "utf8"));
      const { head, range } = headOf(messages);
      const text = transcript(head);
      const { system, user } = observerPrompt(text);
      for (let attempt = 1; attempt <= 3; attempt++) {
        const result = await generateText(`${system}\n\n---\n\n${user}`);
        const parsed = parse.parseMemorySectionXml(result.text);
        const observations = parse.sanitizeObservationLines(parsed.observations ?? "");
        if (!observations.trim()) {
          console.log(`${name}: empty observations (attempt ${attempt})`);
          continue;
        }
        const block = renderBlock(
          observations,
          range,
          parsed.currentTask,
          parsed.suggestedResponse,
        );
        writeFileSync(
          out,
          `${JSON.stringify(
            {
              observer: OBSERVER,
              ms: result.ms,
              headMessages: head.length,
              headTranscriptTokens: tokens(text),
              observationTokens: tokens(observations),
              blockTokens: tokens(block),
              range,
              raw: result.text,
              observations,
              currentTask: parsed.currentTask,
              suggestedResponse: parsed.suggestedResponse,
              block,
              reminder: REMINDER,
            },
            null,
            2,
          )}\n`,
        );
        writeFileSync(path.join(dir, "head-transcript.txt"), text);
        console.log(
          `${name}: head ${tokens(text)} tok -> observations ${tokens(observations)} tok in ${result.ms} ms`,
        );
        return;
      }
      throw new Error(`${name}: observer produced no observations`);
    }),
  );
}

if (process.argv[1]?.endsWith("observe.ts")) await main(path.resolve(process.argv[2] ?? ""));
