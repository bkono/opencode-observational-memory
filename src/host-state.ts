import { estimateTokenCount } from "tokenx";
import { z } from "zod";
import { type HostStateSnapshot, todoList } from "./records.ts";
import { resultBody } from "./transcript.ts";
import type { IndexedTranscript, RequestMessage } from "./units.ts";

/** B73: default budget for skill text carried in the memory block. */
export const SKILL_TOKENS = 16_000;
type Skills = Pick<HostStateSnapshot, "skills" | "agedSkills">;

const TODO_INPUT = z.object({ todos: todoList });

function latestOmittedTodos(
  entries: IndexedTranscript["entries"],
  omitted: ReadonlySet<string>,
  previous: HostStateSnapshot["todos"],
) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.kind !== "head" || entry.owner.role !== "assistant") continue;
    const { owner } = entry;
    const call = owner.message.content.findLast(
      (part) =>
        part.type === "tool-call" &&
        part.name === "todowrite" &&
        owner.tools.some(({ content }) =>
          content.some((result) => result.id === part.id && result.result.type !== "error"),
        ),
    );
    if (call?.type === "tool-call")
      return omitted.has(owner.id) ? TODO_INPUT.safeParse(call.input).data?.todos : undefined;
  }
  return previous;
}

function hasObjective(message: RequestMessage, objective: string): boolean {
  return (
    message.role === "user" &&
    message.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n")
      .includes(objective)
  );
}

export function omittedGoalSource(
  entries: IndexedTranscript["entries"],
  omitted: ReadonlySet<string>,
  objective = "<untrusted_objective>\n",
): boolean {
  return entries.some(
    (entry) =>
      entry.kind === "head" &&
      omitted.has(entry.owner.id) &&
      hasObjective(entry.owner.message, objective),
  );
}

function goalBlock(goal: string) {
  const escaped = goal.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<untrusted_objective>\n${escaped}\n</untrusted_objective>`;
}

/** B73: `options.skillTokens`. Omitted or invalid keeps the default, 0 turns retention off. */
export function parseSkillTokens(options: unknown): number | undefined {
  const raw =
    options && typeof options === "object" ? Reflect.get(options, "skillTokens") : undefined;
  if (raw === undefined) return;
  const parsed = z.int().min(0).safeParse(raw);
  if (parsed.success) return parsed.data;
  process.stderr.write("[opencode-om] ignored invalid skillTokens option\n");
}

function skillId(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return;
  const id: unknown = Reflect.get(input, "id") ?? Reflect.get(input, "name");
  return typeof id === "string" && id ? id : undefined;
}

/**
 * B73: the transcript decides what is loaded. Each successful `skill` call supersedes earlier
 * loads of that skill, so the order is the order of each skill's newest load. The budget covers
 * every load in that order, raw or omitted, so what is kept does not shift with which loads happen
 * to be raw. Only a reload is certain to bring a dropped skill back. Its text is not stored, so
 * room that opens later restores it only while its original load is still in the request. A load that is still raw model input is not stored, because the model
 * already sees it. The previous snapshot only supplies skills whose load is no longer in the
 * request at all, which happens after host compaction. Those are older than anything the
 * transcript holds.
 */
function retainedSkills(
  entries: IndexedTranscript["entries"],
  omitted: ReadonlySet<string> | "all",
  budget: number,
  previous?: Skills,
): Skills {
  if (budget <= 0) return {};
  const loads = new Map<string, { readonly text: string; readonly raw: boolean }>();
  for (const entry of entries) {
    if (entry.kind !== "head" || entry.owner.role !== "assistant") continue;
    const { owner } = entry;
    for (const part of owner.message.content) {
      if (part.type !== "tool-call" || part.name !== "skill") continue;
      const id = skillId(part.input);
      const result = owner.tools
        .flatMap(({ content }) => content)
        .find((item) => item.id === part.id && item.result.type !== "error");
      if (id === undefined || !result) continue;
      loads.delete(id);
      loads.set(id, {
        text: resultBody(result.result),
        raw: omitted !== "all" && !omitted.has(owner.id),
      });
    }
  }
  const ordered = [
    ...(previous?.skills ?? [])
      .filter(({ id }) => !loads.has(id))
      .map((skill) => ({ ...skill, raw: false })),
    ...[...loads].map(([id, load]) => ({ id, ...load })),
  ];
  let start = ordered.length;
  for (let tokens = 0; start > 0; start--) {
    tokens += estimateTokenCount(ordered[start - 1]?.text ?? "");
    if (tokens > budget) break;
  }
  const stored = (items: typeof ordered) => items.filter(({ raw }) => !raw);
  const skills = stored(ordered.slice(start)).map(({ id, text }) => ({ id, text }));
  const aged = [
    ...(previous?.agedSkills ?? []).filter((id) => !loads.has(id)),
    ...stored(ordered.slice(0, start)).map(({ id }) => id),
  ];
  return {
    ...(skills.length > 0 && { skills }),
    ...(aged.length > 0 && { agedSkills: [...new Set(aged)] }),
  };
}

export function captureHostState(
  entries: IndexedTranscript["entries"],
  omitted: ReadonlySet<string>,
  at: number,
  activeGoal?: string,
  previous?: HostStateSnapshot,
  skills: { readonly tokens?: number; readonly flattened?: boolean } = {},
): HostStateSnapshot | undefined {
  let goal: string | undefined;
  if (activeGoal !== undefined) {
    const objective = goalBlock(activeGoal);
    const retained = entries.some(
      (entry) =>
        (entry.kind === "passthrough" && hasObjective(entry.message, objective)) ||
        (entry.kind === "head" &&
          !omitted.has(entry.owner.id) &&
          hasObjective(entry.owner.message, objective)),
    );
    if (
      !retained &&
      (previous?.goal === activeGoal || omittedGoalSource(entries, omitted, objective))
    )
      goal = activeGoal;
  }
  const todos = latestOmittedTodos(entries, omitted, previous?.todos);
  // A text checkpoint flattens the tail it keeps, so every load loses its raw form at once.
  const kept = retainedSkills(
    entries,
    skills.flattened ? "all" : omitted,
    skills.tokens ?? SKILL_TOKENS,
    previous,
  );
  return goal !== undefined || todos || kept.skills || kept.agedSkills
    ? { asOf: new Date(at).toISOString(), goal, todos, ...kept }
    : undefined;
}

function renderSkills({ skills = [], agedSkills = [] }: Skills): string {
  if (skills.length === 0 && agedSkills.length === 0) return "";
  const parts: string[] = [];
  if (skills.length > 0)
    parts.push(
      "These skills were loaded earlier in this conversation. Their text is kept here word for word, so each one is still loaded. Do not load one again unless you have evidence its files changed.",
      ...skills.map(({ id, text }) => `<skill id=${JSON.stringify(id)}>\n${text}\n</skill>`),
    );
  if (agedSkills.length > 0)
    parts.push(
      `These skills were loaded earlier and their text is not kept here: ${agedSkills.map((id) => `\`${id}\``).join(", ")}. Unless a skill's full text is still visible elsewhere in this conversation, load it again with the skill tool before you apply it, cite it or hand it to another agent.`,
    );
  return `\n\n<loaded-skills>\n${parts.join("\n")}\n</loaded-skills>`;
}

export function renderHostState(state?: HostStateSnapshot): string {
  if (!state) return "";
  const parts = [
    `OpenCode state as of ${state.asOf}. Later goal messages and todowrite calls supersede this snapshot.`,
  ];
  if (state.goal !== undefined) parts.push(goalBlock(state.goal));
  if (state.todos) parts.push(JSON.stringify({ todos: state.todos }).replaceAll("<", "\\u003c"));
  const host = parts.length > 1 ? `\n\n<host-state>\n${parts.join("\n")}\n</host-state>` : "";
  return `${host}${renderSkills(state)}`;
}
