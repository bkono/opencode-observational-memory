import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { STATE_CHILD_TITLE, STATE_GOAL, STATE_TODO, stateCounts } from "./state-input.ts";

export const STATE_LANES = ["L19-openai", "L19-claude"];

async function claudeRequests(project) {
  const directory = join(homedir(), ".claude", "projects", project.replace(/[^a-zA-Z0-9-]/g, "-"));
  const counts = [];
  for (const file of await readdir(directory)) {
    if (!file.endsWith(".jsonl")) continue;
    const lines = (await readFile(join(directory, file), "utf8")).trimEnd().split("\n");
    for (const line of lines) {
      const { type, message } = JSON.parse(line);
      if (type !== "api-request-blob") continue;
      const value = stateCounts(message);
      if (value.state) counts.push(value);
    }
  }
  return counts;
}

export async function stateLane({
  api,
  own,
  sessionID,
  traces,
  until,
  model,
  project,
  childModel,
}) {
  const route = `/api/session/${sessionID}`;
  const child = await api("POST", "/api/session", {
    parentID: sessionID,
    agent: "build",
    model: childModel,
    title: STATE_CHILD_TITLE,
  }).then(own);
  try {
    await api("POST", `/api/session/${child}/prompt`, {
      text: "Call om_fixture with bulk=false and batch=6 now. Wait for the result.",
    });
    await until(
      ({ event, sessionID }) => event === "state-hold" && sessionID === child,
      "running child",
      30_000,
    );
    await api("POST", `${route}/command`, {
      name: "goal",
      text: `${STATE_GOAL}
On the first step, call todowrite with one completed item named ${STATE_TODO}. Then call om_fixture with bulk=false, first with batch=1 and then with batch=2 in a separate step. Never repeat a tool call if its result or the todo list is already visible. Once both fixture results are visible, reply with exactly STATE-CHECKED and stop.`,
    });
    await api("POST", `/api/experimental/session/${sessionID}/wait`);
    return await grade({ api, route, sessionID, traces, model, project, child });
  } finally {
    await api("POST", `/api/session/${child}/interrupt`);
  }
}

async function grade({ api, route, sessionID, traces, model, project, child }) {
  const session = await api("GET", route);
  assert.equal(session.outcome, "succeeded");
  assert.equal(session.model.providerID, model.providerID);
  const entries = traces().filter((entry) => entry.sessionID === sessionID);
  const inputs = entries.filter(({ event }) => event === "state-input");
  const index = inputs.findIndex(({ raw, shaped }) => raw.todoCalls === 1 && !shaped.todoCalls);
  const projection = inputs[index];
  assert.ok(projection, "The activation did not omit the host todo call");
  const { raw, shaped } = projection;
  assert.equal(raw.goals, 1);
  assert.equal(raw.todos, 1);
  assert.deepEqual(shaped, {
    goals: 1,
    todos: 1,
    todoCalls: 0,
    state: 1,
    oldHints: 0,
    children: [child],
  });
  assert.equal(projection.stateRole, "user");
  assert.match(projection.prefix, /^[a-f0-9]{64}$/);
  assert.equal(
    inputs[index + 1]?.prefix,
    projection.prefix,
    "Stable host state rewrote the prefix",
  );
  const requests =
    model.providerID === "openai"
      ? entries.filter(({ event }) => event === "state-wire").map(({ counts }) => counts)
      : await claudeRequests(project);
  const providerInput = requests.find(
    ({ goals, todos, state, oldHints, children }) =>
      goals === 1 &&
      todos === 1 &&
      state === 1 &&
      oldHints === 0 &&
      children.length === 1 &&
      children[0] === child,
  );
  assert.ok(providerInput, "No provider request carried one copy of projected state");
  const activation = entries.find(({ event }) => event === "state-seed")?.anchor;
  assert.ok(activation);
  return {
    model,
    activation,
    projection,
    providerInput,
    stablePrefix: true,
  };
}
