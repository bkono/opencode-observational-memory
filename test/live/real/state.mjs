import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  providerState,
  STATE_ACTIVATIONS,
  STATE_CHILD_TITLE,
  STATE_GOAL,
  STATE_TODO,
  UPDATED_TODO,
} from "./state-input.ts";

export const STATE_LANES = ["L19-openai", "L19-claude"];

export async function claudeRequests(project) {
  const directory = join(homedir(), ".claude", "projects", project.replace(/[^a-zA-Z0-9-]/g, "-"));
  const captures = [];
  for (const file of await readdir(directory)) {
    if (!file.endsWith(".jsonl")) continue;
    const blobs = new Map();
    const shapes = new Map();
    const requests = new Map();
    const lines = (await readFile(join(directory, file), "utf8")).trimEnd().split("\n");
    for (const line of lines) {
      const record = JSON.parse(line);
      if (record.type === "api-request-blob") blobs.set(record.hash, record.message);
      else if (record.type === "api-request-shape") shapes.set(record.shapeHash, record.shape);
      else if (record.type === "api-request") {
        const previous = record.base ? requests.get(record.base) : [];
        assert.ok(previous && previous.length >= record.keep, "Missing Claude request base");
        const hashes = [...previous.slice(0, record.keep), ...record.tail];
        requests.set(record.id, hashes);
        captures.push({
          nativeID: file.slice(0, -6),
          at: Date.parse(record.timestamp),
          ...providerState({
            messages: hashes.map((hash) => blobs.get(hash)),
            system: shapes.get(record.shapeHash)?.system,
          }),
          complete: hashes.every((hash) => blobs.has(hash)) && shapes.has(record.shapeHash),
        });
      }
    }
  }
  return captures.sort((a, b) => a.at - b.at);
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
  const wait = () => api("POST", `/api/experimental/session/${sessionID}/wait`);
  const send = async (text) => {
    await api("POST", `${route}/prompt`, { text });
    await wait();
  };
  const child = await api("POST", "/api/session", {
    parentID: sessionID,
    agent: "build",
    model: childModel,
    title: STATE_CHILD_TITLE,
  }).then(own);
  const childRoute = `/api/session/${child}`;
  try {
    await api("POST", `${childRoute}/prompt`, {
      text: "Call om_fixture with bulk=false and batch=6 now. Wait for the result.",
    });
    await until(
      ({ event, sessionID }) => event === "state-hold" && sessionID === child,
      "running child",
      30_000,
    );
    await api("POST", `${route}/command`, {
      name: "goal",
      text: `${STATE_GOAL}. Call todowrite once with one completed item named ${STATE_TODO}. Then reply exactly STATE-DONE. Do not call other tools.`,
    });
    await wait();
    await api("POST", `${route}/command`, { name: "goal", text: "clear" });
    const reply = "All previous actions are finished. Only reply CHECKPOINT. Do not call tools.";
    await send(
      `${STATE_ACTIVATIONS[0]}. ${reply}\nIgnore this padding:\n${"state context ".repeat(900)}`,
    );
    const { time: running } = await api("GET", childRoute);
    assert.ok(
      running.busy > (running.idle ?? 0),
      "Child must still be running at the first activation",
    );
    await send(
      `Replace the todo list with exactly one completed item named ${UPDATED_TODO} using todowrite. Then reply STATE-UPDATED.`,
    );
    assert.equal((await api("POST", `${childRoute}/interrupt`)).interrupted, true);
    await api("POST", `/api/experimental/session/${child}/wait`);
    const { time: finished } = await api("GET", childRoute);
    assert.ok(finished.idle >= running.busy, "Expected child execution to settle");
    await send("The child has finished. Reply exactly DONE. No tools.");
    await send(`${STATE_ACTIVATIONS[1]}. ${reply}`);
    return await grade({ api, route, sessionID, traces, model, project, settledAt: finished.idle });
  } finally {
    await api("POST", `${childRoute}/interrupt`);
  }
}

async function grade({ api, route, sessionID, traces, model, project, settledAt }) {
  const session = await api("GET", route);
  assert.equal(session.outcome, "succeeded");
  assert.equal(session.model.providerID, model.providerID);
  const entries = traces().filter((entry) => entry.sessionID === sessionID);
  const inputs = entries.filter(({ event }) => event === "state-input");
  const activations = entries.filter(
    ({ event, record }) => event === "record" && record.kind === "activation",
  );
  assert.deepEqual(
    activations.map(({ record }) => record.chunkIds),
    STATE_ACTIVATIONS.map((id) => [id]),
  );
  const [first, second] = activations;
  assert.deepEqual(first.record.hostState.todos, [{ content: STATE_TODO, status: "completed" }]);
  assert.deepEqual(second.record.hostState.todos, [{ content: UPDATED_TODO, status: "completed" }]);
  assert.notEqual(first.record.hostState.asOf, second.record.hostState.asOf);
  const stable = inputs.filter(({ call }) => first.call <= call && call < second.call);
  const [projection] = stable;
  const refreshed = inputs.find(({ call }) => call === second.call);
  assert.deepEqual(projection.shaped, {
    goals: 1,
    todos: 1,
    updated: 0,
    todoCalls: 0,
    state: 1,
    oldHints: 0,
    snapshots: [{ todos: first.record.hostState.todos }],
  });
  assert.ok(
    stable.some(({ raw }) => raw.updated === 1),
    "No newer visible todo call",
  );
  assert.ok(stable.length >= 3 && stable.every(({ prefix }) => prefix === projection.prefix));
  assert.notEqual(refreshed.prefix, projection.prefix);
  assert.deepEqual(refreshed.shaped, {
    ...projection.shaped,
    todos: 0,
    updated: 1,
    snapshots: [{ todos: second.record.hostState.todos }],
  });
  const requests =
    model.providerID === "openai"
      ? entries
          .filter(({ event }) => event === "state-wire")
          .map(({ counts, blocks, at }) => ({
            counts,
            blocks,
            at,
            complete: true,
          }))
      : await claudeRequests(project);
  const sameUserBlock = (blocks, prefix = projection.prefix) =>
    blocks?.length === 1 && blocks[0].role === "user" && blocks[0].prefix === prefix;
  const providerInput = requests.find(({ blocks, complete }) => complete && sameUserBlock(blocks));
  const refreshIndex = requests.findIndex(
    ({ blocks, complete }) => complete && sameUserBlock(blocks, refreshed.prefix),
  );
  const providerRefresh = requests[refreshIndex];
  assert.deepEqual(providerInput?.counts, projection.shaped);
  assert.deepEqual(providerRefresh?.counts, refreshed.shaped);
  assert.ok(
    requests
      .slice(0, refreshIndex)
      .some(
        ({ blocks, counts, at }, i) =>
          sameUserBlock(blocks) &&
          counts.updated === 1 &&
          at >= settledAt &&
          requests[i - 1]?.at < settledAt &&
          sameUserBlock(requests[i - 1]?.blocks),
      ),
    "No consecutive stable provider requests across the todo update and child completion",
  );
  return {
    model,
    activations: activations.map(({ call, record }) => ({
      call,
      trigger: record.trigger,
      snapshot: record.hostState,
    })),
    stableCalls: stable.length,
    stablePrefix: projection.prefix,
    refreshedPrefix: refreshed.prefix,
    providerInput: providerInput.counts,
    providerRefresh: providerRefresh.counts,
  };
}
