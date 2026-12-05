import { z } from "zod";
import type { RunningChild } from "./host.ts";
import type { IndexedTranscript, RequestMessage } from "./units.ts";

const TODO_INPUT = z.object({
  todos: z.array(
    z.object({
      content: z.string(),
      status: z.enum(["pending", "in_progress", "completed", "cancelled"]),
    }),
  ),
});

export interface HostState {
  readonly goal?: string;
  readonly children: readonly RunningChild[];
}

function latestOmittedTodos(entries: IndexedTranscript["entries"], omitted: ReadonlySet<string>) {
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

export function renderHostState(
  entries: IndexedTranscript["entries"],
  omitted: ReadonlySet<string>,
  state?: HostState,
): string {
  const parts: string[] = [];
  if (state?.goal !== undefined) {
    const escaped = state.goal
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
    const objective = `<untrusted_objective>\n${escaped}\n</untrusted_objective>`;
    const retained = entries.some(
      (entry) =>
        (entry.kind === "passthrough" && hasObjective(entry.message, objective)) ||
        (entry.kind === "head" &&
          !omitted.has(entry.owner.id) &&
          hasObjective(entry.owner.message, objective)),
    );
    if (!retained && omittedGoalSource(entries, omitted, objective))
      parts.push(`Active OpenCode goal:\n${objective}`);
  }
  const todos = latestOmittedTodos(entries, omitted);
  const children = state?.children.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (todos || children?.length) {
    const facts = { todos, runningChildren: children?.length ? children : undefined };
    parts.push(JSON.stringify(facts).replaceAll("<", "\\u003c"));
  }
  return parts.length ? `\n\n<host-state>\n${parts.join("\n")}\n</host-state>` : "";
}
