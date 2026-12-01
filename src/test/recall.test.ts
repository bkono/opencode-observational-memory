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

test("B48: a query returns the 5 newest hits with ±1 neighbour, case-insensitive", () => {
  const src = source(
    Array.from({ length: 19 }, (_, i) =>
      user(`u${i}`, i % 3 === 1 ? `Found NeEdLe at ${i}` : `Neighbor ${i}`),
    ),
  );
  const output = recall(src, { query: "needle" });
  expect(unitIds(output)).toEqual(Array.from({ length: 15 }, (_, i) => `u${i + 3}`));
  expect(output).not.toContain("Found NeEdLe at 1\n");
  expect(output).toContain("Found NeEdLe at 16");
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
