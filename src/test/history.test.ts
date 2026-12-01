import { expect, test } from "vitest";
import { bindAliases, firstDeleted, type Row, seedFork } from "../history.ts";
import { type IndexEntry, replay } from "../store.ts";
import { rng } from "./context-fixtures.ts";

const root = "ses_source";
const entries = [
  ["u1", "user", 100],
  ["a1", "assistant", 110],
  ["c1", "compaction", 120],
  ["u2", "user", 130],
  ["a2", "assistant", 140],
] satisfies IndexEntry[];

const row = (id: string, type: string, created: number): Row => ({ id, type, created });
const index = (seen: readonly IndexEntry[]) => ({
  entries: seen,
  pos: new Map(seen.map(([id], position) => [id, position])),
});

function source(seen = entries) {
  return replay(
    seen.map((entry, seq) => ({
      v: 1,
      seq,
      at: entry[2],
      anchor: entry[0],
      seen: [entry],
      kind: "future",
      payload: `for ${entry[0]}`,
    })),
  );
}

test("B51: history distinguishes a checkpoint window from a deleted indexed suffix", () => {
  const snapshot = source();
  const unchanged = [
    row("c1", "compaction", 120),
    row("u2", "user", 130),
    row("a2", "assistant", 140),
  ];
  expect(firstDeleted(snapshot, unchanged, snapshot.aliases)).toBeUndefined();
  expect(firstDeleted(snapshot, unchanged.slice(0, 2), snapshot.aliases)).toBe("a2");
  expect(firstDeleted(snapshot, [row("unindexed-old", "compaction", 115)], snapshot.aliases)).toBe(
    "c1",
  );
  expect(
    firstDeleted(snapshot, [row("unindexed-new", "compaction", 150)], snapshot.aliases),
  ).toBeUndefined();
});

test.each([
  { type: "before" as const, tip: "a1", count: 2 },
  { type: "through" as const, tip: "c1", count: 3 },
])(
  "B52: fork boundary $type excludes records beyond the source boundary",
  ({ type, tip, count }) => {
    const forkRows = [
      row("copy-u1", "user", 100),
      row("copy-a1", "assistant", 110),
      ...(type === "through" ? [row("copy-c1", "compaction", 120)] : []),
    ];
    const seed = seedFork(source(), root, { type, messageID: "c1" }, forkRows);
    expect(seed.anchor).toBe(tip);
    expect(seed.change.records).toHaveLength(count);
    expect(seed.change.records.at(-1)).toMatchObject({ kind: "future", payload: `for ${tip}` });
  },
);

test("B52: zero bindings use the unindexed source checkpoint boundary's created time", () => {
  const seen = entries.slice(0, 2);
  const boundaryRow = row("unindexed", "compaction", 120);
  const seed = seedFork(
    source(seen),
    root,
    { type: "through", messageID: boundaryRow.id },
    [row("copy-c", "compaction", 120)],
    boundaryRow,
  );
  expect(seed.change.aliases).toEqual([]);
  expect(seed.anchor).toBe("a1");
  expect(seed.seen).toEqual(seen);
  expect(seed.change.records).toHaveLength(2);
});

test("B52: duplicate (type, created) fingerprints align only where every order agrees", () => {
  const seen = [
    ["a", "user", 100],
    ["b", "user", 100],
    ["c", "user", 100],
    ["tail", "assistant", 110],
  ] satisfies IndexEntry[];
  const rows = [row("x", "user", 100), row("y", "user", 100), row("z", "assistant", 110)];
  expect(bindAliases(index(seen), new Map(), rows)).toEqual(new Map([["z", "tail"]]));
  expect(bindAliases(index(seen), new Map([["y", "b"]]), rows)).toEqual(
    new Map([
      ["x", "a"],
      ["y", "b"],
      ["z", "tail"],
    ]),
  );
  const seed = seedFork(source(seen), root, { type: "through", messageID: "tail" }, rows);
  expect(seed.change.records).toEqual([
    expect.objectContaining({ kind: "future", anchor: "tail" }),
  ]);
});

test("B52: duplicate fingerprint binding agrees with exhaustive small ordered alignments", () => {
  const random = rng(5217);
  for (let trial = 0; trial < 200; trial++) {
    const seen = Array.from(
      { length: 1 + Math.floor(random() * 6) },
      (_, i): IndexEntry => [`u${i}`, "user", Math.floor(random() * 3)],
    );
    const rows = Array.from({ length: 1 + Math.floor(random() * 6) }, (_, i) =>
      row(`copy${i}`, "user", Math.floor(random() * 3)),
    );
    const alignments: Map<string, string>[] = [];
    function enumerate(r: number, start: number, pairs: Map<string, string>) {
      const next = rows[r];
      if (!next) {
        alignments.push(pairs);
        return;
      }
      enumerate(r + 1, start, pairs);
      for (let i = start; i < seen.length; i++) {
        const entry = seen[i];
        if (entry?.[2] === next.created)
          enumerate(r + 1, i + 1, new Map([...pairs, [next.id, entry[0]]]));
      }
    }
    enumerate(0, 0, new Map());
    const max = Math.max(...alignments.map((pairs) => pairs.size));
    const best = alignments.filter((pairs) => pairs.size === max);
    const expected = new Map(
      [...(best[0] ?? [])].filter(([id, canon]) => best.every((pairs) => pairs.get(id) === canon)),
    );
    expect(bindAliases(index(seen), new Map(), rows), `trial ${trial}`).toEqual(expected);
  }
});
