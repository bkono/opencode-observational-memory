import { z } from "zod";
import { type HostStateSnapshot, todoList } from "./records.ts";
import type { IndexedTranscript, RequestMessage } from "./units.ts";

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

export function captureHostState(
  entries: IndexedTranscript["entries"],
  omitted: ReadonlySet<string>,
  at: number,
  activeGoal?: string,
  previous?: HostStateSnapshot,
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
  return goal !== undefined || todos
    ? { asOf: new Date(at).toISOString(), goal, todos }
    : undefined;
}

export function renderHostState(state?: HostStateSnapshot): string {
  if (!state) return "";
  const parts = [
    `OpenCode state as of ${state.asOf}. Later goal messages and todowrite calls supersede this snapshot.`,
  ];
  if (state.goal !== undefined) parts.push(goalBlock(state.goal));
  if (state.todos) parts.push(JSON.stringify({ todos: state.todos }).replaceAll("<", "\\u003c"));
  return `\n\n<host-state>\n${parts.join("\n")}\n</host-state>`;
}
