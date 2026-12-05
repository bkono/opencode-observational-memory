import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { providerState, STATE_CHILD_TITLE, STATE_GOAL, STATE_TODO } from "./state-input.ts";

export const STATE_LANES = ["L19-openai", "L19-claude"];

async function claudeRequests(project) {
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
          ...providerState({
            messages: hashes.map((hash) => blobs.get(hash)),
            system: shapes.get(record.shapeHash)?.system,
          }),
          complete: hashes.every((hash) => blobs.has(hash)) && shapes.has(record.shapeHash),
        });
      }
    }
  }
  return captures;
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
    await api("POST", `${route}/command`, { name: "goal", text: "clear" });
    for (const text of [
      "Reply exactly STATE-ONE. No tools.",
      "Reply exactly STATE-TWO. No tools.",
    ]) {
      await api("POST", `${route}/prompt`, { text });
      await api("POST", `/api/experimental/session/${sessionID}/wait`);
    }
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
  const projection = inputs.find(({ raw, shaped }) => raw.todoCalls === 1 && !shaped.todoCalls);
  assert.ok(projection, "The activation did not omit the host todo call");
  const { raw, shaped } = projection;
  const children = [{ id: child, agent: "build", title: STATE_CHILD_TITLE }];
  assert.equal(raw.goals, 1);
  assert.equal(raw.todos, 1);
  assert.deepEqual(shaped, {
    goals: 1,
    todos: 1,
    todoCalls: 0,
    state: 1,
    oldHints: 0,
    children,
  });
  assert.equal(projection.stateRole, "user");
  assert.match(projection.prefix, /^[a-f0-9]{64}$/);
  const [stableFirst, stableSecond] = inputs.slice(-2);
  assert.equal(stableFirst.shaped.state, 1);
  assert.deepEqual(stableFirst.shaped.children, children);
  assert.deepEqual(stableSecond.shaped, stableFirst.shaped);
  assert.equal(stableSecond.prefix, stableFirst.prefix, "Stable host state rewrote the prefix");
  const requests =
    model.providerID === "openai"
      ? entries
          .filter(({ event }) => event === "state-wire")
          .map(({ counts, blocks }) => ({ counts, blocks, complete: true }))
      : await claudeRequests(project);
  const block = [{ role: "user", prefix: projection.prefix }];
  const providerIndex = requests.findIndex(
    ({ blocks, complete }) =>
      complete && blocks.length === 1 && blocks[0].prefix === projection.prefix,
  );
  assert.ok(providerIndex >= 0, "No provider request carried the projected OM block");
  assert.deepEqual(requests[providerIndex].blocks, block);
  const providerInput = requests[providerIndex].counts;
  assert.deepEqual(providerInput, shaped);
  const sameUserBlock = (blocks) =>
    blocks?.length === 1 && blocks[0].role === "user" && blocks[0].prefix === stableFirst.prefix;
  assert.ok(
    requests.some(
      ({ blocks }, i) => sameUserBlock(blocks) && sameUserBlock(requests[i + 1]?.blocks),
    ),
    "The provider never reused the stable user block",
  );
  const activation = entries.find(({ event }) => event === "state-seed")?.anchor;
  assert.ok(activation);
  return {
    model,
    activation,
    projection,
    providerInput,
    stablePrefix: stableFirst.prefix,
  };
}
