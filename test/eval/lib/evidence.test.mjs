import { expect, test } from "vitest";
import { gradeClaude } from "../grade/a.mjs";
import {
  contextPairs,
  finalText,
  gradeCheckpointRows,
  joinClaude,
  joinOpenAI,
  sameOffContext,
  toolCalls,
  turnRows,
} from "./evidence.mjs";

test("does not treat missing context capture as proof of no-op on the off arm", () => {
  const left = { sessionID: "mine", call: 1, sha: "body", toolsSha: "tools", toolNames: ["read"] };
  expect(sameOffContext(contextPairs([left], [], "mine"))).toBe(false);
  expect(sameOffContext(contextPairs([left], [left], "mine"))).toBe(true);
  expect(sameOffContext(contextPairs([left], [{ ...left, toolsSha: "other" }], "mine"))).toBe(
    false,
  );
});

test("joins an OpenAI send to the matching response attempt, usage, and activation", () => {
  const model = { providerID: "openai" };
  const request = (call, at) => ({ sessionID: "mine", call, at, kind: "primary", model });
  const step = request(2, 100);
  const output = { type: "function_call", id: "item", name: "read", arguments: "{}" };
  const wire = { ...step, attempt: 2, transport: "ws", body: { input: ["delta"] } };
  const base = {
    sessionID: "mine",
    post: [request(1, 70), step],
    requests: [request(1, 75), step],
    wire: [wire],
  };
  const rows = [1, 2].map((input) => ({ type: "assistant", tokens: { input }, model }));
  const joined = joinOpenAI({
    ...base,
    rows,
    changes: [{ at: 80, kind: "activation" }],
    received: [
      { ...wire, attempt: 1, body: { type: "response.completed", response: { id: "ignored" } } },
      { ...wire, body: { type: "response.output_item.done", item: output } },
      {
        ...wire,
        body: {
          type: "response.completed",
          response: { id: "actual", output: [{ ...output, arguments: "" }] },
        },
      },
    ],
  });
  expect(joined[1]).toEqual({
    post: step,
    wire: [{ transport: "ws", body: wire.body, responseID: "actual", output: [output] }],
    usage: { input: 2 },
    boundaries: ["activation"],
  });
});

test("uses only the requested turn and separates manual and switch checkpoints", () => {
  const reply = {
    id: "reply",
    type: "assistant",
    content: [
      {
        type: "tool",
        id: "tool",
        name: "read",
        state: { input: { path: "sample" }, status: "completed" },
      },
      { type: "text", text: "answer" },
    ],
  };
  const prompt = { id: "prompt", type: "user" };
  const rows = turnRows([reply, prompt, reply, { id: "next", type: "user" }, reply], prompt.id);
  expect(finalText(rows)).toBe("answer");
  expect(toolCalls(rows)).toEqual([
    { name: "read", id: "tool", step: "reply", input: { path: "sample" }, status: "completed" },
  ]);
  const compaction = (reason, created) => ({
    type: "compaction",
    status: "completed",
    reason,
    time: { created },
  });
  const checkpoints = [compaction("manual", 1), compaction("auto", 2), compaction("auto", 6)];
  expect(gradeCheckpointRows(checkpoints, "mine", 3).map(({ trigger }) => trigger)).toEqual([
    "manual",
    "auto",
    "provider-switch",
  ]);
  const record = { claudeSessionID: "native" };
  expect(
    joinClaude({
      samples: [
        { at: 1.75, record },
        { at: 6, record },
      ],
      changes: [],
      rows: checkpoints,
      primary: [{ at: 1.5 }, { at: 5.5 }],
    })[1].boundaries,
  ).toEqual(["compaction"]);
});

test.each([
  ["unattributable", 19, [{ at: 18, kind: "activation" }], null],
  ["fresh-or-changed", 21, [{ at: 18, kind: "activation" }], true],
  ["fresh-or-changed", 21, [], false],
  ["unattributable", 21, [{ at: 21.5, kind: "activation" }], false],
])(
  "attributes Claude native IDs using capture-post timestamps (%s)",
  (kind, since, changes, ok) => {
    const record = (claudeSessionID, ...hashes) => ({
      claudeSessionID,
      history: hashes.map((hash) => ({ hash })),
    });

    const joined = joinClaude({
      samples: [
        { at: 5, record: record("first", "a") },
        { at: 15, since: 14, record: record("first", "a", "b") },
        { at: 25, since, record: record("second", "c") },
      ],
      changes,
      rows: [],
      primary: [
        { at: 0, call: 1 },
        { at: 10, call: 2 },
        { at: 20, call: 3 },
      ],
    });
    const grade = gradeClaude(joined);
    expect(joined[2].requestCall).toBe(3);
    expect(grade).toMatchObject({
      ok,
      transitions: ["initial", "continue-or-catch-up", kind],
      unattributable: kind === "unattributable" ? 1 : 0,
    });
  },
);

test("a late poll with the old Claude ID does not erase the next request's activation", () => {
  const record = (claudeSessionID, ...hashes) => ({
    claudeSessionID,
    history: hashes.map((hash) => ({ hash })),
  });
  const joined = joinClaude({
    samples: [
      { at: 5, record: record("first", "a") },
      { at: 22, since: 21, record: record("first", "a", "late") },
      { at: 30, since: 29, record: record("second", "new") },
    ],
    changes: [{ at: 18, kind: "activation" }],
    rows: [],
    primary: [
      { at: 0, call: 1 },
      { at: 10, call: 2 },
      { at: 20, call: 3 },
    ],
  });
  expect(joined[2]).toMatchObject({
    requestCall: 3,
    boundaries: ["activation"],
    unattributable: false,
  });
  expect(gradeClaude(joined)).toMatchObject({ budget: 2, failures: [], unattributable: 0 });
});
