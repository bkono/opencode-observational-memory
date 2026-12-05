import { expect, test, vi } from "vitest";
import type { RunningChild } from "../host.ts";
import { memoryStorage } from "../store.ts";
import type { RequestMessage } from "../units.ts";
import { fixture, requestEvent, SID, text } from "./context-fixtures.ts";

const goal = "<untrusted_objective>\nVerify &amp; report\n</untrusted_objective>";
const todos = [{ content: "Publish the result", status: "pending" }];

function todoCall(f: ReturnType<typeof fixture>, input: unknown, failed = false) {
  const id = f.tool("Todos updated");
  const assistant = f.raw.at(-2);
  const result = f.raw.at(-1);
  if (assistant?.role !== "assistant" || result?.role !== "tool")
    throw new Error("Expected a pair");
  f.raw.splice(
    -2,
    2,
    { ...assistant, content: [{ type: "tool-call", id: `call-${id}`, name: "todowrite", input }] },
    {
      ...result,
      content: [
        {
          type: "tool-result",
          id: `call-${id}`,
          name: "todowrite",
          result: failed
            ? { type: "error", value: "Denied" }
            : { type: "text", value: "Todos updated" },
        },
      ],
    },
  );
  return id;
}

function output(messages: readonly RequestMessage[]) {
  return messages
    .flatMap(({ content }) => content.flatMap((part) => (part.type === "text" ? [part.text] : [])))
    .join("\n");
}

async function activate(f: ReturnType<typeof fixture>, units: string[], id: string) {
  const anchor = f.assistant("Retained answer");
  await f.buffer(id, units, 10);
  await f.store.commit({
    sessionId: SID,
    anchor,
    at: f.now,
    change: { kind: "activate", chunkIds: [id], trigger: "threshold", visibleUnits: [] },
  });
}

test("B30/B34/B40/B69: projection preserves the native goal and restores only omitted host state", async () => {
  const activeGoal = vi.fn(async () => "Verify & report");
  let children: RunningChild[] = [
    { id: "ses_b", agent: "reviewer", title: "Review" },
    { id: "ses_a", agent: "worker", title: "Implement" },
  ];
  const f = fixture({ host: { activeGoal, runningChildren: async () => children } });
  const older = f.user("Earlier request");
  const kickoff = f.user(goal, "injected", true);
  const completed = todoCall(f, { todos });
  await activate(f, [older], "earlier");

  const before = await f.send();
  expect(output(before.messages).split(goal)).toHaveLength(2);
  expect(output(before.messages)).not.toContain('"todos"');
  expect(JSON.stringify(before.messages)).toContain("Publish the result");
  expect(activeGoal).not.toHaveBeenCalled();

  await activate(f, [kickoff, completed], "state");
  const reminder = { role: "user", content: [text(goal)] } satisfies RequestMessage;
  const withNative = await f.send({ messages: [...f.raw, reminder] });
  expect(withNative.messages.at(-1)).toBe(reminder);
  expect(output(withNative.messages).split(goal)).toHaveLength(2);
  expect(output(withNative.messages)).not.toContain("Active OpenCode goal");

  const projected = (await f.send()).messages;
  const after = output(projected);
  expect(after.split(goal)).toHaveLength(2);
  expect(after.match(/Publish the result/g)).toHaveLength(1);
  expect(after).toContain("Active OpenCode goal");
  expect(after).toContain('"runningChildren":[{"id":"ses_a","agent":"worker","title":"Implement"}');
  expect(projected.some(({ id }) => id === completed || id === kickoff)).toBe(false);
  expect(after).not.toMatch(/current-task|suggested-response/);

  children.reverse();
  f.user("Continue");
  const appended = (await f.send()).messages;
  expect(appended.slice(0, projected.length)).toEqual(projected);

  children = children.filter(({ id }) => id === "ses_b");
  const generate = requestEvent(f.raw);
  await f.generate(generate);
  expect(generate.messages).toEqual((await f.send()).messages);
  expect(output(generate.messages)).not.toContain("ses_a");
});

test("B69: a failed todo call does not replace host state and a successful clear does", async () => {
  const f = fixture();
  const old = todoCall(f, { todos });
  todoCall(f, { todos: [{ content: "Denied update", status: "pending" }] }, true);
  await activate(f, [old], "state");
  expect(output((await f.send()).messages)).toContain("Publish the result");
  const clear = todoCall(f, { todos: [] });
  expect(output((await f.send()).messages)).not.toContain("Publish the result");
  await activate(f, [clear], "cleared");
  expect(output((await f.send()).messages)).toContain('{"todos":[]}');
});

test("B69: an omitted old goal cannot pull a different objective into model input", async () => {
  const f = fixture({ host: { activeGoal: async () => "New objective" } });
  const old = f.user(goal, "injected", true);
  await activate(f, [old], "old-goal");
  const projected = output((await f.send()).messages);
  expect(projected).not.toMatch(/Verify &amp; report|New objective|<host-state>/);
});

test("B19/B57: replay ignores legacy hint fields in v1 chunks and reflections without writing", async () => {
  const storage = memoryStorage();
  const f = fixture({ storage });
  const older = f.user("Earlier request");
  await activate(f, [older], "earlier");
  const anchor = f.raw.at(-1)?.id;
  if (!anchor) throw new Error("Expected an anchor");
  await f.store.commit({
    sessionId: SID,
    anchor,
    at: f.now,
    change: {
      kind: "reflect",
      visibleUnits: [],
      candidate: {
        id: "older-history",
        observations: "- Preserved reflection",
        observationTokens: 3,
        basis: { chunkIds: ["earlier"] },
      },
    },
  });
  const prefix = `om/v1/${SID}/r/`;
  for (const { key, value } of (await storage.scan({ prefix })).entries) {
    if (value && typeof value === "object" && "kind" in value)
      if (value.kind === "chunk" || value.kind === "reflection")
        await storage.set(key, { ...value, task: "Legacy task", suggestion: "Legacy suggestion" });
  }
  const stored = await storage.scan({ prefix });
  const restarted = fixture({ storage });
  const projected = output((await restarted.send({ messages: f.raw })).messages);
  expect(projected).toContain("Preserved reflection");
  expect(projected).not.toMatch(/Legacy (task|suggestion)/);
  expect(await storage.scan({ prefix })).toEqual(stored);
});
