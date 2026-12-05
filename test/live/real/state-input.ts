import { createHash } from "node:crypto";

export const STATE_GOAL = "P1_STATE_GOAL";
export const STATE_TODO = "P1_STATE_TODO";
export const UPDATED_TODO = "P1_UPDATED_TODO";
export const STATE_CHILD_TITLE = "OM state running child";
export const CHILD_FINISHED = "P1_CHILD_FINISHED";
export const STATE_ACTIVATIONS = ["P1_ACTIVATE_FIRST", "P1_ACTIVATE_SECOND"] as const;

export function stateCounts(input: unknown) {
  const strings: string[] = [];
  let todoCalls = 0;
  let structuredTodos = 0;
  let structuredUpdated = 0;
  function visit(node: unknown) {
    if (typeof node === "string") strings.push(node);
    else if (node && typeof node === "object") {
      if (
        "type" in node &&
        node.type === "tool-call" &&
        "name" in node &&
        node.name === "todowrite"
      )
        todoCalls++;
      if (
        "content" in node &&
        node.content === STATE_TODO &&
        "status" in node &&
        node.status === "completed"
      )
        structuredTodos++;
      if (
        "content" in node &&
        node.content === UPDATED_TODO &&
        "status" in node &&
        node.status === "completed"
      )
        structuredUpdated++;
      for (const value of Object.values(node)) visit(value);
    }
  }
  visit(input);
  const text = strings.join("\n");
  const count = (pattern: RegExp) => [...text.matchAll(pattern)].length;
  const snapshots: unknown[] = [
    ...text.matchAll(/<host-state>\n([\s\S]*?)\n<\/host-state>/g),
  ].flatMap(([, body]) => {
    const json = body?.split("\n").at(-1);
    if (!json?.startsWith("{")) return [];
    const fields: unknown = JSON.parse(json);
    return [fields];
  });
  return {
    goals: count(/<untrusted_objective>\nP1_STATE_GOAL\b/g),
    todos: structuredTodos + count(/"content":"P1_STATE_TODO","status":"completed"/g),
    updated: structuredUpdated + count(/"content":"P1_UPDATED_TODO","status":"completed"/g),
    todoCalls,
    state: count(/<host-state>/g),
    oldHints: count(/<(?:current-task|suggested-response)>/g),
    snapshots,
  };
}

export function providerState(input: unknown) {
  const blocks: { role: string; prefix: string }[] = [];
  let childFinished = false;
  function visit(node: unknown) {
    if (!node || typeof node !== "object") return;
    if ("role" in node && typeof node.role === "string" && "content" in node) {
      const content =
        typeof node.content === "string"
          ? node.content
          : Array.isArray(node.content)
            ? node.content
                .flatMap((part: unknown) =>
                  part &&
                  typeof part === "object" &&
                  "text" in part &&
                  typeof part.text === "string"
                    ? [part.text]
                    : [],
                )
                .join("")
            : "";
      if (node.role === "user" && content.includes(CHILD_FINISHED)) childFinished = true;
      for (const [block] of content.matchAll(
        /<observational-memory>[\s\S]*?<\/observational-memory>/g,
      ))
        blocks.push({ role: node.role, prefix: createHash("sha256").update(block).digest("hex") });
      return;
    }
    for (const value of Object.values(node)) visit(value);
  }
  visit(input);
  return { counts: stateCounts(input), blocks, childFinished };
}
