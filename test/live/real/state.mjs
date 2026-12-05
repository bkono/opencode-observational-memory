import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { STATE_GOAL, STATE_TODO, stateCounts } from "./state-input.ts";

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

export async function stateLane({ api, sessionID, traces, model, project }) {
  const route = `/api/session/${sessionID}`;
  await api("POST", `${route}/command`, {
    name: "goal",
    text: `${STATE_GOAL}
Call todowrite with one pending item named ${STATE_TODO}. Then call om_fixture with bulk=false and batch=1 in a separate step. If the fixture result is already visible, reply with exactly STATE-CHECKED and stop without calling any tool again. The pending item is expected.`,
  });
  await api("POST", `/api/experimental/session/${sessionID}/wait`);
  const session = await api("GET", route);
  assert.equal(session.outcome, "succeeded");
  assert.equal(session.model.providerID, model.providerID);
  const entries = traces().filter((entry) => entry.sessionID === sessionID);
  const projection = entries.find(
    ({ event, raw, shaped }) => event === "state-input" && raw.todoCalls === 1 && !shaped.todoCalls,
  );
  assert.ok(projection, "The activation did not omit the host todo call");
  const { raw, shaped } = projection;
  assert.equal(raw.goals, 1);
  assert.deepEqual(shaped, { goals: 1, todos: 1, todoCalls: 0, state: 1, oldHints: 0 });
  const requests =
    model.providerID === "openai"
      ? entries.filter(({ event }) => event === "state-wire").map(({ counts }) => counts)
      : await claudeRequests(project);
  const providerInput = requests.find(
    ({ goals, todos, state, oldHints }) =>
      goals === 1 && todos === 1 && state === 1 && oldHints === 0,
  );
  assert.ok(providerInput, "No provider request carried one copy of projected state");
  const activation = entries.find(({ event }) => event === "state-seed")?.anchor;
  assert.ok(activation);
  return {
    model,
    activation,
    projection,
    providerInput,
  };
}
