export const STATE_GOAL = "P1_STATE_GOAL";
export const STATE_TODO = "P1_STATE_TODO";

export function stateCounts(input: unknown) {
  const strings: string[] = [];
  let todoCalls = 0;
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
      for (const value of Object.values(node)) visit(value);
    }
  }
  visit(input);
  const text = strings.join("\n");
  const count = (pattern: RegExp) => [...text.matchAll(pattern)].length;
  return {
    goals: count(/<untrusted_objective>\nP1_STATE_GOAL\b/g),
    todos: count(/"content":"P1_STATE_TODO","status":"pending"/g),
    todoCalls,
    state: count(/<host-state>/g),
    oldHints: count(/<(?:current-task|suggested-response)>/g),
  };
}
