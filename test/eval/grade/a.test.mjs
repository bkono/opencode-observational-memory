import { expect, test } from "vitest";
import { gradeClaude, gradeOpenAI } from "./a.mjs";

const usage = { input: 9, cache: { read: 90, write: 1 } };
const post = (messageHashes, toolsSha = "tools") => ({
  systemSha: "system",
  toolsSha,
  messageHashes,
});
const wire = (input, fields = {}) => ({
  transport: "ws",
  body: { input, instructions: "system", tools: ["read"], ...fields },
});

test("accepts strict post extension, a linked continuation, and a reconstructable full retry", () => {
  const returned = {
    type: "message",
    id: "provider-item",
    role: "assistant",
    content: [{ type: "output_text", text: "reply1", annotations: [], logprobs: [] }],
  };
  const replay = { ...returned, id: undefined, content: [{ type: "output_text", text: "reply1" }] };
  expect(
    gradeOpenAI([
      { post: post(["a"]), wire: [{ ...wire(["a"]), responseID: "r1", output: [returned] }] },
      {
        post: post(["a", "reply1", "b"]),
        wire: [
          { ...wire(["b"], { previous_response_id: "r1" }), responseID: "r2", output: ["reply2"] },
        ],
        usage,
      },
      {
        post: post(["a", "reply1", "b", "reply2", "c"]),
        wire: [wire(["a", replay, "b", "reply2", "c"])],
        usage,
      },
    ]),
  ).toMatchObject({ ok: true, compared: 2, continuations: 1, failures: [] });
});

function continuationWith(fields, boundaries = []) {
  return [
    {
      post: post(["a"]),
      wire: [{ ...wire(["a"]), responseID: "r1", output: ["reply1"] }],
    },
    {
      post: post(["a", "reply1", "b"]),
      wire: [
        {
          ...wire(["b"], { type: "response.create", previous_response_id: "r1", ...fields }),
          responseID: "r2",
          output: ["reply2"],
        },
      ],
      boundaries,
      usage,
    },
    {
      post: post(["a", "reply1", "b", "reply2", "c"]),
      wire: [wire(["a", "reply1", "b", "reply2", "c"], fields)],
      usage,
    },
  ];
}

test.each([
  ["instructions", { instructions: "new instructions" }],
  ["tools", { tools: ["changed read"] }],
  ["tool choice", { tool_choice: "required" }],
])("rejects changed continuation %s despite stable context hashes", (_name, fields) => {
  expect(gradeOpenAI(continuationWith(fields))).toMatchObject({
    ok: false,
    continuations: 1,
    failures: [{ index: 1, reason: "wire-settings" }],
  });
});

test("accepts unchanged continuation settings independently of the frame envelope", () => {
  expect(gradeOpenAI(continuationWith({}))).toMatchObject({
    ok: true,
    continuations: 1,
    failures: [],
  });
});

test.each(["activation", "reflection", "day-rollover"])(
  "requires a full request for changed settings at %s",
  (boundary) => {
    const settings = { instructions: "rebased" };
    const requests = continuationWith(settings, [boundary]);
    expect(gradeOpenAI(requests)).toMatchObject({
      ok: false,
      compared: 1,
      continuations: 1,
      failures: [{ index: 1, reason: "wire-settings" }],
    });
    requests[1].wire = [wire(["a", "reply1", "b"], settings)];
    expect(gradeOpenAI(requests)).toMatchObject({
      ok: true,
      compared: 1,
      continuations: 0,
      failures: [],
    });
  },
);

test("rejects post changes and unlinked frames, and scores cache except on activation", () => {
  expect(
    gradeOpenAI([
      { post: post(["a"]), wire: [{ ...wire(["a"]), responseID: "r1" }] },
      { post: post(["b"]), wire: [wire(["b"])], boundaries: ["activation"] },
      { post: post(["b", "c"], "different"), wire: [wire(["a"])], usage: { ...usage, input: 10 } },
      {
        post: post(["b", "c", "d"], "different"),
        wire: [{ transport: "http", body: { input: ["d"], previous_response_id: "r1" } }],
        usage,
      },
      { post: post(["b", "c", "d", "e"]), boundaries: ["day-rollover"], usage },
    ]),
  ).toMatchObject({
    ok: false,
    compared: 2,
    failures: [
      { index: 2, reason: "context-prefix" },
      { index: 2, reason: "cache-read" },
      { index: 2, reason: "wire-prefix" },
      { index: 3, reason: "wire-continuation" },
      { index: 4, reason: "wire-missing" },
    ],
  });
  expect(gradeOpenAI([]).ok).toBe(false);
});

test("checks Claude history extension and budgets native ID changes at observed boundaries", () => {
  const sample = (claudeSessionID, hashes, boundaries) => ({
    record: { claudeSessionID, history: hashes.map((hash) => ({ hash })) },
    boundaries,
  });
  const before = sample("one", ["a"]);
  const continuation = sample("one", ["a", "b"]);
  expect(
    gradeClaude([
      before,
      continuation,
      sample("two", ["new"], ["activation", "reflection"]),
      sample("three", ["checkpoint"], ["compaction"]),
    ]),
  ).toMatchObject({ ok: true, distinctIDs: 3, budget: 4 });
  expect(gradeClaude([before, sample("one", ["rewrite"]), sample("two", ["reset"])])).toMatchObject(
    {
      ok: false,
      distinctIDs: 2,
      budget: 1,
      failures: [
        { index: 1, reason: "history-prefix" },
        { index: 2, reason: "unexpected-session-change" },
      ],
    },
  );
});

test("rejects an unattributable native ID change above budget", () => {
  const record = (claudeSessionID) => ({ claudeSessionID, history: [{ hash: "a" }] });
  expect(
    gradeClaude([{ record: record("a") }, { record: record("b"), unattributable: true }]),
  ).toMatchObject({ ok: false, distinctIDs: 2, budget: 1, unattributable: 1 });
});
