import { estimateTokenCount } from "tokenx";
import { expect, test } from "vitest";
import { timeFormats } from "../projection.ts";
import { type RecallSource, recall } from "../recall.ts";
import { replay } from "../store.ts";
import { indexTranscript, type RequestMessage, transcriptTape } from "../units.ts";
import { bulk, CHILD, fixture, SID, text } from "./context-fixtures.ts";

function user(id: string, value: string): RequestMessage {
  return { id, role: "user", content: [text(value)] };
}

function source(
  messages: readonly RequestMessage[],
  overrides: Partial<RecallSource> = {},
): RecallSource {
  const facts = new Map();
  const snapshot = overrides.snapshot ?? replay([]);
  const zone = "UTC";
  const transcript = indexTranscript(
    transcriptTape(messages, snapshot.aliases),
    facts,
    timeFormats(zone).timestamp,
    new Map(),
    { observedUnitIds: new Set(), memo: new Map() },
  );
  return { sessionID: SID, transcript, facts, zone, snapshot, ...overrides };
}

const unitIds = (output: string) => [...output.matchAll(/^\[unit (.+)\]$/gm)].map(([_, id]) => id);

test("B48: a range returns the inclusive slice, including comma segments", () => {
  const src = source(Array.from({ length: 5 }, (_, i) => user(`u${i}`, `Raw detail ${i}`)));
  const output = recall(src, { range: "u0:u1, u3:u4" });
  expect(unitIds(output)).toEqual(["u0", "u1", "u3", "u4"]);
  expect(output).not.toContain("Raw detail 2");
  expect(output).toContain("Raw detail 4");
});

test("B48: a query shows the five newest passages first and discloses older matches", () => {
  const src = source(
    Array.from({ length: 19 }, (_, i) =>
      user(`u${i}`, i % 3 === 1 ? `Found NeEdLe at ${i}` : `Neighbor ${i}`),
    ),
  );
  const output = recall(src, { query: "needle" });
  expect(unitIds(output)).toEqual(["u16", "u13", "u10", "u7", "u4"]);
  expect(output).not.toContain("Neighbor");
  expect(output).toContain("older matches omitted");
  expect(output).not.toContain("Found NeEdLe at 1\n");
  expect(output).toContain("Found NeEdLe at 16");
});

function reads(...values: string[]): RequestMessage[] {
  return [
    {
      role: "assistant",
      id: "parallel",
      content: values.map((_, i) => ({
        type: "tool-call",
        name: "read",
        id: `t${i}`,
        input: { path: `file${i}` },
      })),
    },
    {
      role: "tool",
      content: values.map((value, i) => ({
        type: "tool-result",
        name: "read",
        id: `t${i}`,
        result: { type: "text", value },
      })),
    },
  ];
}

const policy = "Release condition: Albatross-17 must pass before promotion.";
const query = "albatross-17";

function preview(output: string) {
  return Buffer.from(output).subarray(0, 51_200).toString().split("\n").slice(0, 2_000).join("\n");
}

function follow(src: RecallSource, output: string, label = "Expand") {
  const prefix = `${label}: om_recall(`;
  const call = output.split("\n").find((line) => line.startsWith(prefix));
  if (!call) throw new Error(`Missing ${label} call`);
  return recall(src, JSON.parse(call.slice(prefix.length, -1)));
}

test.each([
  [2, 6_000],
  [3, 7_600],
])(
  "B48/#19: the first host preview includes the evidence after %i parallel reads of %i tokens",
  (count, size) => {
    const src = source(reads(...Array(count).fill(bulk(size)), policy));
    const output = recall(src, { query });
    expect(preview(output).includes(policy)).toBe(true);
    expect(output).toContain("Tool Result read");
    expect(output).toContain(`t${count}`);
    expect(output).toContain(`file${count}`);
    expect(output).not.toContain("file0");
    expect(output).not.toContain(" data");
  },
);

test("B48: a huge neighbour and a long matching result leave room for the qualification and expansion", () => {
  const detail = "A successful build alone does not authorize promotion.";
  const src = source([
    user("before", bulk(25_000)),
    ...reads("wrong source", `${bulk(5_000)} Original context ${bulk(300)}\n${policy}\n${detail}`),
  ]);
  const output = recall(src, { query });
  expect(preview(output)).toContain(`${policy}\n${detail}`);
  expect(output).not.toContain("Original context");
  const expanded = follow(src, output);
  expect(preview(expanded)).toContain("Original context");
  expect(preview(expanded)).toContain(policy);
  expect(expanded).not.toContain("wrong source");
  expect(unitIds(expanded)).toEqual(["parallel"]);
});

test("B48: page the selected source in both directions within the host line limit", () => {
  const src = source(
    reads("wrong file", `Start${"\n".repeat(1300)}${policy}${"\n".repeat(1100)}End`),
  );
  const expanded = follow(src, recall(src, { query }));
  expect(preview(expanded)).toContain(policy);
  expect(preview(follow(src, expanded, "Earlier"))).toContain("Start");
  expect(preview(follow(src, expanded, "Later"))).toContain("End");
  expect(preview(expanded)).toEqual(expanded);
  expect(expanded).not.toContain("wrong file");
  expect(recall(src, { range: "parallel", part: 99 })).toContain("unavailable");
});

test.each(["字".repeat(6_500), "a\n".repeat(800).trim(), "€".repeat(6_500)])(
  "B49: leave oversized sets of matches whole within byte, line and token budgets (#%#)",
  (literal) => {
    const src = source(Array.from({ length: 5 }, (_, i) => user(`u${i}`, `Start ${literal} End`)));
    const output = recall(src, { query: literal });
    expect(preview(output)).toEqual(output);
    expect(estimateTokenCount(output)).toBeLessThanOrEqual(20_000);
    expect(output).toContain("older matches omitted");
    expect(unitIds(output)[0]).toBe("u4");
    expect(output.split(`Start ${literal} End`).length - 1).toBe(unitIds(output).length);
  },
);

test("B48: preserve provenance and corrections across and within sources", () => {
  const output = recall(
    source([
      user("instruction", "Do not release Albatross-17."),
      { role: "assistant", id: "idea", content: [text("Perhaps release Albatross-17?")] },
      ...reads(
        "Albatross-17 allowed",
        `Albatross-17 passed${bulk(800)}Correction: Albatross-17 failed`,
      ),
    ]),
    { query },
  );
  expect(unitIds(output)).toEqual(["parallel", "parallel", "parallel", "idea", "instruction"]);
  expect(output).toMatch(/t1.*\n.*Correction: Albatross-17 failed/);
  expect(output).toMatch(/t0.*\n.*Albatross-17 allowed/);
  expect(output).toMatch(/Assistant.*\n.*Perhaps release/);
  expect(output).toMatch(/User.*\n.*Do not release/);
});

test("B48: a correction at the edge of the previous hit keeps its qualification", () => {
  const body =
    "Albatross-17: passed\nBuild 230\nTests green\nReview pending\nAlbatross-17:\nFAILED rerun. Do NOT promote.";
  const output = recall(source([user("u", body)]), { query });
  expect(output).toContain(body);
});

test("B48: repeated searches still reach the source and quoted navigation stays inert", () => {
  const messages = [user("original", policy)];
  for (const id of ["a1", "a2", "a3"]) {
    const name = "om_recall";
    const value = recall(source(messages), { query });
    messages.push(
      { role: "assistant", id, content: [{ type: "tool-call", id, name, input: { query } }] },
      {
        role: "tool",
        content: [{ type: "tool-result", id, name, result: { type: "text", value } }],
      },
    );
  }
  const src = source(messages);
  const output = recall(src, { query });
  expect(unitIds(output)).toEqual(["original"]);
  expect(unitIds(follow(src, output))).toEqual(["original"]);
  const quoted = recall(src, { query: "matching passage" });
  expect(unitIds(quoted)).toEqual(["a3", "a2", "a1"]);
  expect(unitIds(follow(src, quoted))).toEqual(["a3"]);
  expect(quoted).toContain("Tool Result om_recall");
});

test("B49: a preview miss is distinct from a complete miss, with redaction before matching", () => {
  const miss = recall(source([user("u", "Nothing here")]), { query });
  expect(miss).toContain("No matching raw history");
  expect(miss).not.toContain("not searched");
  const src = source(reads(`data:image/png;base64,SECRET visible ${bulk(10_000)} ${policy}`));
  expect(recall(src, { query })).toContain("not searched");
  expect(unitIds(recall(src, { query: "SECRET" }))).toEqual([]);
  const output = recall(src, { query: "visible" });
  expect(output).toContain("[inline data]");
  expect(output).not.toContain("SECRET");
  expect(follow(src, output)).not.toContain("SECRET");
  expect(output).toContain("not searched");
});

test("B48: a query cannot match reasoning after character 2000, but renders it on a hit", () => {
  const src = source([
    {
      id: "reasoning",
      role: "assistant",
      content: [{ type: "reasoning", text: `early-hit ${"x".repeat(2_700)} late-needle` }],
    },
  ]);
  expect(unitIds(recall(src, { query: "late-needle" }))).toEqual([]);
  expect(recall(src, { query: "early-hit" })).toContain("late-needle");
});

test("B49: recall caps 20k total, 8k per tool result, 4k reasoning", () => {
  const f = fixture();
  const one = f.tool(`VISIBLE_TOOL ${bulk(10_000)} HIDDEN_TOOL`);
  f.raw.unshift({
    id: "reasoning",
    role: "assistant",
    content: [{ type: "reasoning", text: `${"x".repeat(4_025)} HIDDEN_REASON` }],
  });
  f.tool(bulk(10_000));
  const three = f.tool(bulk(10_000));
  const src = source(f.raw);
  const tool = recall(src, { range: one });
  const result = tool.split("Tool Result read: ")[1] ?? "";
  expect(result).toContain("VISIBLE_TOOL");
  expect(result).not.toContain("HIDDEN_TOOL");
  expect(estimateTokenCount(result)).toBeGreaterThan(7_500);
  expect(estimateTokenCount(result)).toBeLessThanOrEqual(8_000);
  const reason = recall(src, { range: "reasoning" });
  expect(reason.match(/x+/)?.[0]).toHaveLength(4_000);
  expect(reason).not.toContain("HIDDEN_REASON");
  const all = recall(src, { range: `reasoning:${three}` });
  expect(estimateTokenCount(all)).toBeGreaterThan(19_500);
  expect(estimateTokenCount(all)).toBeLessThanOrEqual(20_000);
});

test("B50: recall returns omitted units from the actual hook transcript", async () => {
  const f = fixture();
  const ask = f.user("Read the receipt");
  const omitted = f.tool("Exact receipt: Indigo Heron, 2819");
  f.assistant();
  f.user("Recall it");
  await f.buffer("chunk", [ask, omitted], 100);
  await f.store.commit({
    sessionId: SID,
    anchor: f.raw.at(-1)?.id ?? "fixture",
    at: f.now,
    change: { kind: "activate", chunkIds: ["chunk"], trigger: "block", visibleUnits: [] },
  });
  expect(JSON.stringify((await f.send()).messages)).not.toContain("Indigo Heron");
  const value = await f.recall(SID, { range: `${ask}:${omitted}` });
  expect(unitIds(value)).toEqual([ask, omitted]);
  expect(value).toContain("Indigo Heron, 2819");
  const hit = await f.recall(SID, { query: "Indigo Heron" });
  expect(unitIds(hit)).toEqual([omitted]);
  expect(hit).toContain("Exact receipt: Indigo Heron, 2819");
});

test("B50: a pre-compaction range returns ids and the session.read pointer; without the tool it names sqlite_fts", () => {
  const input = { range: "oldA:oldZ" };
  const src = source([user("after", "Checkpoint")], { compacted: true, access: "code" });
  const output = recall(src, input);
  expect(output).toContain(SID);
  expect(output).toContain("oldA");
  expect(output).toContain("oldZ");
  expect(output).toContain("opencode.session.read");
  expect(output).toContain('direction: "around"');
  expect(output).toContain('direction: "after"');
  expect(output).toContain("limit: 50");
  expect(output).toContain("full: true");
  expect(recall({ ...src, access: "direct" }, input)).toContain("opencode_session_read");
  expect(recall({ ...src, access: undefined }, input)).toContain("experimental.sqlite_fts: true");
  expect(recall(src, { query: "receipt" })).toContain("opencode.session.search");
  expect(recall({ ...src, transcript: undefined }, input)).toContain("opencode.session.read");
});

test("B50: fork recall maps canonical ids to fork ids, and unbound ids to the owning ancestor", () => {
  const snapshot = replay([
    {
      kind: "fork",
      v: 1,
      seq: 0,
      at: 3,
      anchor: "root3",
      seen: [
        ["root1", "user", 1],
        ["root2", "user", 2],
        ["root3", "user", 3],
      ],
      from: "ses_ancestor",
      boundary: { type: "through", messageID: "root3" },
      aliases: [
        ["copy2", "root2"],
        ["copy3", "root3"],
      ],
      ancestry: [
        {
          sessionID: "ses_ancestor",
          aliases: [
            ["parent1", "root1"],
            ["parent2", "root2"],
          ],
        },
      ],
      records: [],
    },
  ]);
  const src = source([user("copy2", "After compaction"), user("copy3", "Latest raw detail")], {
    snapshot,
    access: "code",
  });
  expect(unitIds(recall(src, { range: "root2:root3" }))).toEqual(["copy2", "copy3"]);
  const hit = recall(src, { query: "Latest raw detail" });
  expect(unitIds(hit)).toEqual(["copy3"]);
  expect(unitIds(follow(src, hit))).toEqual(["copy3"]);
  expect(follow({ ...src, transcript: undefined }, hit)).toContain('messageID: "copy3"');
  const pointer = recall(src, { range: "root1:root2" });
  expect(pointer).toContain('sessionID: "ses_ancestor"');
  expect(pointer).toContain('messageID: "parent1"');
  expect(pointer).toContain("parent2");
});

test("B50: a compacted fork searches the child before falling back to its nearest ancestors", () => {
  const base = source([user("checkpoint", "Compacted checkpoint")], {
    compacted: true,
    access: "code",
  });
  const query = "receipt only from the child before compaction";
  const stored = new Map<string, string>([[SID, query]]);
  const result = recall(
    {
      ...base,
      snapshot: {
        ...base.snapshot,
        ancestry: ["ses_parent", "ses_root"].map((sessionID) => ({
          sessionID,
          aliases: new Map(),
        })),
      },
    },
    { query },
  );
  const targets = [...result.matchAll(/opencode\.session\.search\(\{ sessionID: "([^"]+)"/g)].map(
    ([, id]) => id,
  );
  expect(targets).toEqual([SID, "ses_parent", "ses_root"]);
  expect(stored.get(targets[0] ?? "")).toBe(query);
});

test("B50: compact older-history instructions retain the search tool and fork order", () => {
  const base = source([], { compacted: true, access: "direct" });
  const ancestry = ["ses_parent", "ses_root"].map((sessionID) => ({
    sessionID,
    aliases: new Map(),
  }));
  const output = recall(
    { ...base, snapshot: { ...base.snapshot, ancestry } },
    { query: "字".repeat(6_000) },
  );
  expect(preview(output)).toMatch(/opencode_session_search.*ses_primary.*ses_parent.*ses_root/s);
  expect(estimateTokenCount(output)).toBeLessThanOrEqual(20_000);
});

test("B53: subagent requests lack om_recall, and a child's call is rejected", async () => {
  const f = fixture();
  f.user("Child input");
  const event = await f.send({
    sessionID: CHILD,
    tools: {
      om_recall: { description: "OM recall", input: { type: "object" } },
      untouched: { description: "Other tool", input: { type: "object" } },
    },
  });
  expect(Object.keys(event.tools)).toEqual(["untouched"]);
  expect(event.messages).toEqual(f.raw);
  await expect(f.recall(CHILD, { query: "Child" })).rejects.toThrow();
  expect(f.store.records(CHILD)).toEqual([]);
});
