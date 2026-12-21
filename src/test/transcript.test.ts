import { readFileSync } from "node:fs";
import { Media, ProviderID } from "@opencode/ai";
import { estimateTokenCount } from "tokenx";
import { expect, test } from "vitest";
import { EMPTY_STATE } from "../engine/index.ts";
import { hostFrom } from "../host.ts";
import { timeFormats } from "../projection.ts";
import { renderTranscript } from "../transcript.ts";
import { indexTranscript, type RequestMessage, transcriptTape } from "../units.ts";
import { SID, text } from "./context-fixtures.ts";

type Host = Parameters<typeof hostFrom>[0];
type Row = Awaited<ReturnType<Host["session"]["context"]>>[number];
type Part = RequestMessage["content"][number];
const stamp = (day: number, minute: number) => Date.UTC(2026, 10, day, 23, minute);
const time = (created = stamp(29, 30)) => ({ created });
const model = { providerID: "openai", id: "gpt-6.1-sol" };
const image = {
  type: "media",
  media: Media.base64("RkFLRV9JTUFHRQ==", "image/png"),
  filename: "chart.png",
} satisfies Extract<Part, { type: "media" }>;
const pdf = {
  type: "media",
  media: Media.base64("RkFLRV9QREY=", "application/pdf"),
  filename: "report.pdf",
} satisfies Extract<Part, { type: "media" }>;
const file = {
  type: "file",
  mime: "image/png",
  name: "plot.png",
  uri: "data:image/png;base64,RkFLRV9GSUxF",
} as const;

async function render(messages: RequestMessage[], rows: Row[], selected?: string[]) {
  const unused = () => {
    throw new Error("Not a transcript dependency");
  };
  const host = hostFrom({
    session: { context: async () => rows, get: unused },
    model: { list: unused },
  });
  const facts = await host.rows(SID);
  const indexed = indexTranscript(
    transcriptTape(messages),
    facts,
    timeFormats("UTC").timestamp,
    new Map(),
    { observedUnitIds: EMPTY_STATE.observedUnitIds, memo: new Map() },
  );
  const units = selected ? indexed.units.filter(({ id }) => selected.includes(id)) : indexed.units;
  return renderTranscript(indexed, units, facts, "UTC");
}

test("B7/B20/B21/B22/B23: golden observer transcript over every v2.4.3 part and row kind", async () => {
  const user = {
    id: "msg_user",
    type: "user",
    time: time(),
    text: "Inspect these inputs.",
  } as const;
  const assistant = {
    id: "msg_agent",
    type: "assistant",
    agent: "build",
    model,
    finish: "tool-calls",
    time: { created: stamp(29, 31), completed: stamp(29, 33) },
    content: [],
  } satisfies Row;
  const synthetic = [
    { id: "msg_fork", description: "Fork notice", text: "Forked from the input." },
    { id: "msg_goal", metadata: { source: "goal" }, text: "Continue toward the goal." },
    {
      id: "msg_kickoff",
      description: "Goal: review records",
      metadata: { source: "goal" },
      text: "Begin reviewing.",
    },
    {
      id: "msg_shell_result",
      metadata: { source: "shell" },
      text: '<background-result kind="shell">all done</background-result>',
    },
    {
      id: "msg_code",
      description: "Script",
      metadata: { source: "codemode" },
      text: "A code-mode job completed.",
    },
    { id: "msg_image", description: "Image generation", text: "Image job completed." },
    { id: "msg_watch", metadata: { source: "console.watch" }, text: "Watch delivered." },
    { id: "msg_background", text: "Work moved to the background." },
  ].map((item) => ({ ...item, type: "synthetic" as const, time: time(stamp(29, 34)) }));
  const shell = {
    id: "msg_shell",
    type: "shell",
    time: time(stamp(29, 36)),
    shellID: "shell_fixture",
    command: "pwd",
    status: "exited",
  } as const;
  const skill = {
    id: "msg_skill",
    type: "skill",
    time: time(stamp(29, 35)),
    skill: "skill_audit",
    name: "audit",
    text: "Skill instructions.",
  } as const;
  const moved = {
    id: "msg_location",
    type: "location-switched",
    time: time(stamp(29, 37)),
    location: { directory: "/fixture" },
  } as const;
  const checkpoint = {
    id: "msg_checkpoint",
    type: "compaction",
    time: time(stamp(29, 38)),
    reason: "auto",
    status: "completed",
    summary: "Old conversation.",
  } as const;
  const next = {
    id: "msg_next",
    type: "user",
    time: time(Date.UTC(2026, 10, 30, 0, 5)),
    text: "Now give me the result.",
  } as const;
  const call = (id: string, input: unknown) => ({
    type: "tool-call" as const,
    id,
    name: id,
    input,
  });
  const result = (id: string, result: Extract<Part, { type: "tool-result" }>["result"]) => ({
    type: "tool-result" as const,
    id,
    name: id,
    result,
  });
  const userMessage = ({ id, text: body }: { id: string; text: string }): RequestMessage => ({
    id,
    role: "user",
    content: [text(body)],
  });
  const rows: Row[] = [
    user,
    assistant,
    ...synthetic,
    skill,
    shell,
    moved,
    checkpoint,
    next,
    { id: "msg_system", time: time(), type: "system", text: "private system update" },
    { id: "msg_model", time: time(), type: "model-switched", model },
    { id: "msg_switch", time: time(), type: "agent-switched", agent: "build" },
    { id: "msg_idle", time: time(), type: "idle", outcome: "succeeded" },
  ];
  const messages: RequestMessage[] = [
    {
      role: "system",
      content: [text("private system update"), { type: "effort", effort: "high" }],
    },
    { role: "user", content: [text("private id-less goal")] },
    {
      id: user.id,
      role: "user",
      content: [
        text("Loaded skill text."),
        text(user.text),
        text("Attached file: notes.txt\nPlain text."),
        text("Attached directory: records\none.txt"),
        text("Attached file: chart.png"),
        image,
        pdf,
      ],
    },
    {
      id: assistant.id,
      role: "assistant",
      content: [
        text("I'll inspect the inputs."),
        { type: "reasoning", text: "Compare the results." },
        { type: "reasoning", text: "", encrypted: "private reasoning" },
        { ...image, filename: undefined },
        {
          type: "compaction",
          provider: ProviderID.make(model.providerID),
          text: "Provider's prior summary.",
        },
        {
          type: "compaction",
          provider: ProviderID.make(model.providerID),
          encrypted: "private checkpoint",
        },
        { type: "compaction", provider: ProviderID.make(model.providerID), text: null },
        call("hosted", { q: "weather" }),
        result("hosted", { type: "text", value: "Clear skies." }),
        call("json", '{"raw":'),
        call("files", { input: "data:application/pdf;base64,RkFLRV9JTlBVVA==" }),
        call("fail", { path: "/missing" }),
        call("invalid", { path: 7 }),
        call("denied", { path: "/denied" }),
      ],
    },
    {
      role: "tool",
      content: [
        result("json", { type: "json", value: { count: 42 } }),
        result("files", { type: "content", value: [text("Generated a plot."), file] }),
        result("fail", {
          type: "error",
          value: {
            error: { type: "tool.execution", message: "No file." },
            content: [text("Use a different path."), file],
          },
        }),
        result("invalid", {
          type: "error",
          value: { error: { type: "tool.input.invalid", message: "Path must be text." } },
        }),
        result("denied", {
          type: "error",
          value: { error: { type: "permission.rejected", message: "User denied the tool." } },
        }),
      ],
    },
    ...synthetic.map(userMessage),
    userMessage(skill),
    userMessage({
      id: shell.id,
      text: "The following shell command was executed by the user:\n\nCommand:\npwd\n\nOutput:\n/fixture",
    }),
    userMessage({ id: moved.id, text: "The working directory has been changed to /fixture." }),
    userMessage({
      id: checkpoint.id,
      text: `<conversation-checkpoint>\n${checkpoint.summary}\n</conversation-checkpoint>`,
    }),
    userMessage(next),
  ];
  const actual = await render(messages, rows);
  const golden = readFileSync(new URL("./fixtures/transcript.golden.txt", import.meta.url), "utf8");
  expect(`${actual}\n`).toBe(golden);
  expect(actual).not.toMatch(/base64|data:|private /);
  expect(await render(messages, rows, [next.id])).toBe(
    "27 minutes later — 11/30/2026, 12:05 AM UTC\nNov 30 2026:\nUser (12:05 AM): Now give me the result.",
  );
});

test.each([
  {
    source: "goal",
    description: "Goal: Inspect data:image/png;base64,QUJD",
    label: "Goal: Inspect",
    payload: "QUJD",
  },
  {
    source: "shell",
    description: 'printf "%s" "data:image/png;base64,REVG"',
    label: 'printf "%s" "',
    payload: "REVG",
  },
])(
  "B22: redacts inline data in $source descriptions",
  async ({ source, description, label, payload }) => {
    const id = "msg_notice";
    const body = "A host-injected notice.";
    const actual = await render(
      [{ role: "user", id, content: [text(body)] }],
      [{ type: "synthetic", id, time: time(), metadata: { source }, description, text: body }],
    );
    expect(actual).not.toMatch(/data:|base64/i);
    expect(actual).not.toContain(payload);
    expect(actual).toContain(`Host synthetic: ${label}`);
    expect(actual).toContain("[inline data]");
    expect(actual).toContain(body);
  },
);

test("B7: a brief written for another agent reaches the observer nearly whole", async () => {
  const boundary = "Own ONLY src/models/notes.rs. No git writes.";
  const crowd = Object.fromEntries(
    Array.from({ length: 20 }, (_, i) => [`k${i}`, "v".repeat(400)]),
  );
  const call = (id: string, input: unknown) =>
    ({ type: "tool-call", id, name: id, input }) satisfies Part;
  const rendered = await render(
    [
      {
        role: "assistant",
        id: "msg_brief",
        content: [
          call("late", {
            description: "d".repeat(410),
            prompt: `${"x".repeat(5_900)} ${boundary}`,
          }),
          call("crowded", { ...crowd, prompt: boundary }),
          call("oversized", { prompt: "p".repeat(6_100) }),
          call("nested", { options: { prompt: "n".repeat(410) } }),
          call("unstructured", { prompt: { text: boundary } }),
        ],
      },
    ],
    [],
  );
  const lines = rendered.split("\n");
  const line = (title: string) => lines.find((l) => l.startsWith(`${title}:`)) ?? "";
  expect(line("Tool Call late prompt")).toContain(boundary);
  expect(line("Tool Call late")).toBe(
    `Tool Call late: {"description":"${"d".repeat(400)}… [410 chars]"}`,
  );
  expect(line("Tool Call crowded prompt")).toBe(`Tool Call crowded prompt: ${boundary}`);
  expect(line("Tool Call crowded")).toMatch(/^Tool Call crowded: .{2000}… \[\d+ chars\]$/);
  expect(line("Tool Call oversized prompt")).toBe(
    `Tool Call oversized prompt: ${"p".repeat(6_000)}… [6100 chars]`,
  );
  expect(line("Tool Call nested")).toContain(`${"n".repeat(400)}… [410 chars]`);
  expect(line("Tool Call unstructured")).toContain(boundary);
  expect(lines.filter((l) => / prompt: /.test(l.slice(0, 40)))).toHaveLength(3);
});

test("B7: tool results, argument previews, and reasoning are bounded independently", async () => {
  const id = "msg_caps";
  const huge = Object.fromEntries(
    Array.from({ length: 8 }, (_, i) => [`key${i}`, "v".repeat(450)]),
  );
  const rendered = await render(
    [
      {
        role: "assistant",
        id,
        content: [
          { type: "reasoning", text: "r".repeat(2_100) },
          { type: "tool-call", id: "string", name: "string", input: "s".repeat(410) },
          { type: "tool-call", id: "json", name: "json", input: huge },
          {
            type: "tool-result",
            id: "json",
            name: "json",
            result: { type: "text", value: " word".repeat(9_000) },
          },
        ],
      },
    ],
    [],
  );
  expect(rendered).toContain(`${"r".repeat(2_000)}… [truncated]`);
  expect(rendered).toContain(`${"s".repeat(400)}… [410 chars]`);
  expect(rendered).not.toContain("r".repeat(2_001));
  expect(rendered).not.toContain("s".repeat(401));
  const args = rendered.match(/Tool Call json: (.*)… \[\d+ chars\]/)?.[1];
  expect(args?.length).toBe(2_000);
  const result = rendered.split("Tool Result json: ")[1] ?? "";
  expect(result).toMatch(/… \[truncated ~\d+ tokens\]$/);
  expect(estimateTokenCount(result)).toBeLessThanOrEqual(5_000);
  expect(estimateTokenCount(result)).toBeGreaterThan(4_900);
});
