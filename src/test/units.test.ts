import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { computeStatus, EMPTY_STATE } from "../engine/index.ts";
import { indexTranscript, type RequestMessage, transcriptTape } from "../units.ts";
import { text } from "./context-fixtures.ts";

type ToolResult = Extract<RequestMessage, { role: "tool" }>["content"][number]["result"];

const toolCall = (id: string, input: unknown) => ({
  type: "tool-call" as const,
  name: "read_file",
  id,
  input,
});
const toolResult = (id: string, result: ToolResult) => ({
  type: "tool-result" as const,
  name: "read_file",
  id,
  result,
});

function index(messages: RequestMessage[], observedUnitIds: ReadonlySet<string> = new Set()) {
  return indexTranscript(
    transcriptTape(messages),
    new Map(),
    new Intl.DateTimeFormat("en-US"),
    new Map(),
    {
      observedUnitIds,
      memo: new Map(),
    },
  );
}

test("unit and conversation counts match Mastra's TokenCounter golden", () => {
  const { units } = index([
    {
      id: "u1",
      role: "user",
      content: [
        text("  Hello, world!\n\nconst value = { id: 42 };\t"),
        text("naïve café · 日本語 · مرحبا · 👋🌏"),
      ],
    },
    {
      id: "a1",
      role: "assistant",
      content: [{ type: "reasoning", text: "private thought ".repeat(1_000) }],
    },
    { id: "a2", role: "assistant", content: [toolCall("call-only", '{"path":"src/units.ts"}')] },
    {
      id: "a3",
      role: "assistant",
      content: [
        text("Read a file."),
        toolCall("structured", { path: "src/units.ts", start: 100, end: 200 }),
      ],
    },
    {
      role: "tool",
      content: [
        toolResult("structured", {
          type: "json",
          value: {
            lines: ["first line", "second line"],
            ok: true,
            encryptedContent: "ciphertext".repeat(30),
          },
        }),
      ],
    },
    {
      id: "a4",
      role: "assistant",
      content: [
        toolCall("plain", "one path"),
        toolResult("plain", { type: "text", value: "File content with\n  indentation." }),
        toolCall("empty", "another path"),
        toolResult("empty", { type: "text", value: "    " }),
      ],
    },
    {
      id: "a5",
      role: "assistant",
      content: [toolCall("error-data", "one path"), toolCall("error-empty", "another path")],
    },
    {
      role: "tool",
      content: [
        toolResult("error-data", {
          type: "error",
          value: { error: "file missing", content: [text("A path hint.")] },
        }),
        toolResult("error-empty", { type: "error", value: "" }),
      ],
    },
    {
      id: "a6",
      role: "assistant",
      content: [
        toolCall("chunks", "chunks"),
        toolResult("chunks", {
          type: "content",
          value: [text("first chunk"), text("second chunk")],
        }),
      ],
    },
  ]);
  const golden = JSON.parse(
    readFileSync(new URL("./fixtures/mastra-token-counts.json", import.meta.url), "utf8"),
  );
  expect(units.map(({ tokens }) => tokens)).toEqual(golden.messageTokens);
  expect(computeStatus(units, EMPTY_STATE).pendingTokens).toBe(golden.conversationTokens);
  expect(computeStatus([], EMPTY_STATE).pendingTokens).toBe(golden.emptyConversationTokens);
});

test("the unit revision includes provider metadata but excludes host metadata", () => {
  const base = {
    id: "a1",
    role: "assistant",
    content: [text("same answer")],
    providerMetadata: { openresponses: { itemId: "msg_first" } },
    metadata: { source: "host" },
  } satisfies RequestMessage;
  const revision = (message: RequestMessage) => index([message]).units[0]?.revision;

  expect(revision(base)).toBeDefined();
  expect(revision({ ...base, metadata: { source: "other host data" } })).toBe(revision(base));
  expect(
    revision({ ...base, providerMetadata: { openresponses: { itemId: "msg_second" } } }),
  ).not.toBe(revision(base));
});

test("a large field's first, middle and last samples each affect revision", () => {
  const uri = "x".repeat(2 * 1_024 * 1_024);
  const revision = (uri: string) =>
    index([
      { id: "a1", role: "assistant", content: [toolCall("file", {})] },
      {
        role: "tool",
        content: [
          toolResult("file", {
            type: "content",
            value: [{ type: "file", mime: "image/png", uri }],
          }),
        ],
      },
    ]).units[0]?.revision;
  const original = revision(uri);
  expect(original).toBeDefined();
  for (const offset of [0, uri.length / 2, uri.length - 1]) {
    expect(revision(`${uri.slice(0, offset)}y${uri.slice(offset + 1)}`)).not.toBe(original);
  }
});

test("a sampled edit in a byte field changes the revision", () => {
  const data = new Uint8Array(2 * 1_024 * 1_024);
  const revision = () =>
    index([
      {
        id: "a1",
        role: "assistant",
        content: [text("answer")],
        providerMetadata: { example: { data } },
      },
    ]).units[0]?.revision;
  const original = revision();
  data[data.length / 2] = 1;
  expect(original).toBeDefined();
  expect(revision()).not.toBe(original);
});

test("an observed unit has no revision and contributes no pending tokens", () => {
  const { units } = index(
    [{ id: "a1", role: "assistant", content: [text("already observed")] }],
    new Set(["a1"]),
  );
  expect(units).toMatchObject([{ id: "a1", tokens: 0 }]);
  expect(units[0]?.revision).toBeUndefined();
});
