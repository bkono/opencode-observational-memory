import { expect, test } from "vitest";
import { matchingPreparation, seedFork } from "../history.ts";
import { createProjection, timeFormats } from "../projection.ts";
import { createStore, type IndexEntry, memoryStorage, replay } from "../store.ts";
import { rng, START } from "./context-fixtures.ts";
import { recordJson as jsonPhase4, parseRecord as parsePhase4 } from "./fixtures/phase4-records.ts";

const SID = "ses_records";
const PREFIX = `om/v1/${SID}/r/`;
const WRITER = "01234567";
const key = (seq: number, writer = WRITER) => `${PREFIX}${String(seq).padStart(10, "0")}.${writer}`;
const envelope = (seq: number, id = `u${seq}`) => ({
  v: 1,
  seq,
  at: START + seq,
  anchor: id,
  seen: [[id, "user", START + seq]],
});
const chunk = (id: string) => ({
  id,
  observations: `- Receipt ${id}.`,
  observationTokens: 5,
  messageTokens: 10,
  range: `${id}:${id}`,
  unitIds: [id],
});
const buffer = (id: string, created = START) => ({
  sessionId: SID,
  at: created,
  anchor: id,
  seen: [[id, "user", created]] satisfies [string, string, number][],
  change: { kind: "buffer" as const, chunk: chunk(id) },
});
const activate = (id: string) => ({
  sessionId: SID,
  at: START,
  anchor: id,
  change: {
    kind: "activate" as const,
    chunkIds: [id],
    visibleUnits: [],
    trigger: "threshold" as const,
  },
});
const fingerprint = (id: string): IndexEntry => [id, "user", START];

const prepared = {
  ...envelope(1, "keep"),
  kind: "preparation",
  id: "prep",
  keep: "keep",
  keepID: "keep",
  base: "first",
  checkpoint: "check",
  chunkIds: ["first"],
  mode: "text",
  kept: [fingerprint("kept-assistant")],
};
const published = {
  ...envelope(2, "check"),
  kind: "activation",
  trigger: "compaction",
  preparation: "prep",
  chunkIds: ["first"],
  exempt: [],
};
const first = { ...envelope(0, "first"), ...chunk("first"), kind: "chunk" };
const checkpoint = {
  id: "check",
  type: "compaction",
  created: START + 2,
  checkpoint: { status: "completed" as const, native: false, preparation: "prep" },
};

test("A5: a phase-4 reader skips preparation and applies the publishing activation", async () => {
  const storage = memoryStorage();
  const store = createStore(storage, WRITER);
  await store.commit(buffer("first"));
  await store.commit({
    sessionId: SID,
    at: START + 1,
    anchor: "keep",
    seen: [fingerprint("keep")],
    change: { ...prepared, kind: "prepare", mode: "text" },
  });
  await store.commit({
    ...activate("first"),
    at: START + 2,
    anchor: "check",
    seen: [["check", "compaction", START + 2]],
    change: { ...activate("first").change, trigger: "compaction", preparation: "prep" },
  });
  const phase4 = (await storage.scan({ prefix: PREFIX })).entries.map(({ value }) =>
    parsePhase4(value),
  );
  expect(phase4.map((record) => record?.kind)).toEqual(["chunk", "unknown", "activation"]);
  expect(phase4[1]?.seen).toEqual([fingerprint("keep")]);
  expect(phase4[2]).not.toHaveProperty("preparation");
  const oldSnapshot = replay(
    phase4.map((record) =>
      record?.kind === "unknown"
        ? { ...record, kind: "_phase4_unknown" }
        : record && jsonPhase4(record),
    ),
  );
  expect(oldSnapshot.preparation).toBeUndefined();
  expect(oldSnapshot.section?.chunks.map(({ id }) => id)).toEqual(["first"]);
  expect((await store.read(SID)).preparation?.published).toBe(true);
});

test("B51: rewind removes publication at the checkpoint but preserves an earlier preparation", () => {
  const before = replay([first, prepared, published]);
  expect(before.preparation?.published).toBe(true);
  expect([...before.index.pos.keys()]).toEqual(["first", "keep", "kept-assistant", "check"]);
  const rewound = replay([
    first,
    prepared,
    published,
    {
      ...envelope(3, "kept-assistant"),
      seen: [],
      anchor: undefined,
      kind: "rewind",
      to: "check",
      source: "history",
    },
  ]);
  expect(rewound.preparation?.published).toBe(false);
  expect(rewound.section).toBeUndefined();
  expect(rewound.engine.buffered.map(({ id }) => id)).toEqual(["first"]);
  expect(matchingPreparation(rewound, [])).toBeUndefined();
  expect(
    replay([
      first,
      prepared,
      published,
      {
        ...envelope(3),
        seen: [],
        anchor: undefined,
        kind: "rewind",
        to: "keep",
        source: "history",
      },
    ]).preparation,
  ).toBeUndefined();
});

test("B52: a fork inherits a preparation and matches its copied checkpoint before publication", () => {
  const source = replay([
    first,
    {
      ...prepared,
      seen: [...prepared.seen, ["check", "compaction", checkpoint.created]],
    },
  ]);
  const copy = { ...checkpoint, id: "copy" };
  const { change, ...seed } = seedFork(
    source,
    SID,
    { type: "through", messageID: "check" },
    [copy],
    checkpoint,
  );
  const forked = replay([{ ...envelope(0), ...seed, ...change }]);
  expect(forked.aliases.get("copy")).toBe("check");
  expect(matchingPreparation(forked, [copy])?.id).toBe("prep");
  expect(matchingPreparation(forked, [{ ...copy, id: "wrong" }])).toBeUndefined();
});

test("§6.7: only a new matching checkpoint can settle a live preparation for publication", () => {
  const snapshot = replay([first, prepared]);
  expect(matchingPreparation(snapshot, [checkpoint])?.id).toBe("prep");
  expect(matchingPreparation(snapshot, [{ ...checkpoint, id: "first" }])).toBeUndefined();
  for (const preparation of [undefined, "different"]) {
    expect(
      matchingPreparation(snapshot, [
        {
          ...checkpoint,
          checkpoint: { status: "completed", native: false, preparation },
        },
      ]),
    ).toBeUndefined();
  }
  expect(
    matchingPreparation(snapshot, [
      {
        ...checkpoint,
        checkpoint: { status: "failed", reason: "manual" },
      },
    ]),
  ).toBeUndefined();
  expect(
    matchingPreparation(
      replay([
        first,
        prepared,
        {
          ...prepared,
          seq: 2,
          id: "new",
        },
      ]),
      [checkpoint],
    ),
  ).toBeUndefined();
});

test("B57: replay folds 2,500 records across storage pages in key order", async () => {
  const storage = memoryStorage();
  for (let i = 2499; i >= 0; i--) {
    await storage.set(key(i), { ...envelope(i), kind: "future-kind" });
  }
  const scans: Parameters<typeof storage.scan>[0][] = [];
  const store = createStore({
    ...storage,
    scan: (opts) => {
      scans.push(opts);
      return storage.scan(opts);
    },
  });
  const [snapshot, same] = await Promise.all([store.read(SID), store.read(SID)]);
  expect(scans.map(({ after }) => after)).toEqual([undefined, key(999), key(1999)]);
  expect(same).toBe(snapshot);
  expect(snapshot.index.entries.map(([id]) => id)).toEqual(
    Array.from({ length: 2500 }, (_, i) => `u${i}`),
  );
  expect(snapshot.lastAnchor).toBe("u2499");
  await store.commit(buffer("next"));
  expect(scans.slice(3)).toEqual([{ prefix: PREFIX, after: `${PREFIX}0000002499`, limit: 2 }]);
  expect((await storage.scan({ prefix: PREFIX, after: key(2499) })).entries[0]?.key).toMatch(
    /\/0000002500\.[0-9a-f]{8}$/,
  );
});

test("B57: a rejected set leaves state and the request unchanged (activation unapplied)", async () => {
  const storage = memoryStorage();
  let reject = false;
  const store = createStore(
    {
      ...storage,
      set: (k, value) => (reject ? Promise.reject(new Error("disk full")) : storage.set(k, value)),
    },
    WRITER,
  );
  const before = await store.commit(buffer("u1"));
  const project = createProjection(timeFormats("UTC").day);
  const transcript = { units: [], entries: [], unitsById: new Map() };
  const request = project(transcript, before, START).messages;
  reject = true;
  await expect(store.commit(activate("u1"))).rejects.toThrow("disk full");
  const after = await store.read(SID);
  expect(after).toBe(before);
  expect(project(transcript, after, START).messages).toEqual(request);
  expect((await storage.scan({ prefix: PREFIX })).entries).toHaveLength(1);
  reject = false;
  const published = await store.commit(activate("u1"));
  expect(project(transcript, published, START).messages).not.toEqual(request);
});

test("B57: replay is total for unknown chunk ids, key mismatches, and future versions", async () => {
  const storage = memoryStorage();
  await storage.set(key(0), { ...envelope(0), ...chunk("u0"), kind: "chunk" });
  await storage.set(key(1), {
    ...envelope(1),
    kind: "activation",
    trigger: "ttl",
    chunkIds: ["missing", "u0", "u0"],
    exempt: [],
  });
  await storage.set(key(2), { ...envelope(25), kind: "new-kind", original: ["preserve me"] });
  await storage.set(key(3), { ...envelope(3), kind: "new-kind", original: ["preserve me"] });
  await storage.set(key(4), {
    ...envelope(4),
    kind: "activation",
    trigger: "ttl",
    chunkIds: ["u0"],
    exempt: [],
  });
  const snapshot = await createStore(storage).read(SID);
  expect(snapshot.section?.chunks.map(({ id }) => id)).toEqual(["u0"]);
  expect([...snapshot.index.pos.keys()]).toEqual(["u0", "u1", "u3", "u4"]);
  await storage.set(key(5), { ...envelope(5), v: 2, kind: "future" });
  const future = createStore(storage);
  expect(await future.read(SID)).toMatchObject({ readOnly: "version", section: undefined });
  await expect(future.commit(buffer("next"))).rejects.toThrow();
  expect((await storage.scan({ prefix: PREFIX })).entries).toHaveLength(6);
});

test("B57: two writers at one sequence fail open read-only", async () => {
  const storage = memoryStorage();
  await storage.set(key(0), { ...envelope(0), ...chunk("u0"), kind: "chunk" });
  await storage.set(key(0, "89abcdef"), { ...envelope(0), ...chunk("other"), kind: "chunk" });
  const store = createStore(storage);
  expect(await store.read(SID)).toMatchObject({
    readOnly: "writer-conflict",
    engine: { buffered: [] },
  });
  await expect(store.commit(buffer("next"))).rejects.toThrow();
  expect((await storage.scan({ prefix: PREFIX })).entries).toHaveLength(2);
});

test.each([
  [WRITER, "89abcdef"],
  ["89abcdef", WRITER],
])(
  "A6: both writers at the same sequence fail open, whichever nonce sorts first (%s then %s)",
  async (firstNonce, secondNonce) => {
    const storage = memoryStorage();
    const first = createStore(storage, firstNonce);
    const second = createStore(storage, secondNonce);
    await Promise.all([first.read(SID), second.read(SID)]);
    const writes = await Promise.all([first.commit(buffer("u1")), second.commit(buffer("u2"))]);
    expect(writes.map(({ nextSeq }) => nextSeq)).toEqual([1, 1]);

    const snapshots = await Promise.all([
      first.refresh(SID),
      second.refresh(SID),
      createStore(storage).read(SID),
    ]);
    expect(snapshots.map(({ readOnly }) => readOnly)).toEqual([
      "writer-conflict",
      "writer-conflict",
      "writer-conflict",
    ]);
  },
);

test("B57: moving A to B and back advances the still-live writer without a conflict", async () => {
  const storage = memoryStorage();
  const a = createStore(storage, WRITER);
  const b = createStore(storage, "89abcdef");
  await a.commit(buffer("u1", START));
  await b.commit(buffer("u2", START + 1));
  const returned = await a.commit(buffer("u3", START + 2));
  const cold = await createStore(storage).read(SID);
  expect(cold.readOnly).toBeUndefined();
  expect(returned.engine.buffered.map(({ id }) => id)).toEqual(["u1", "u2", "u3"]);
  expect(returned).toEqual(cold);
  expect((await storage.scan({ prefix: PREFIX })).entries.map(({ key }) => key)).toEqual([
    key(0),
    key(1, "89abcdef"),
    key(2),
  ]);
});

test("B39/A6: a read-only inspection sees fresh keys without adopting the writer's cache", async () => {
  const storage = memoryStorage();
  const writer = createStore(storage, WRITER);
  const reader = createStore(storage, "89abcdef");
  await writer.commit(buffer("u1"));
  await reader.read(SID);
  await writer.commit(buffer("u2"));
  expect((await reader.inspect(SID)).nextSeq).toBe(2);
  expect((await reader.read(SID)).nextSeq).toBe(1);
  const reloads: string[] = [];
  expect((await reader.refresh(SID, () => reloads.push(SID))).nextSeq).toBe(2);
  expect(reloads).toEqual([SID]);
});

test("B57: replay(scan) equals the cached snapshot after every commit", async () => {
  for (let seed = 1; seed <= 8; seed++) {
    const random = rng(seed);
    const storage = memoryStorage();
    const store = createStore(storage, WRITER);
    let id = "u0";
    for (let i = 0; i < 50; i++) {
      const action = Math.floor(random() * 4);
      const before = await store.read(SID);
      if (action === 0 || !before.lastAnchor) {
        id = `u${i}`;
        await store.commit(buffer(id, START + i));
      } else if (action === 1) {
        await store.commit(activate(id));
      } else if (action === 2) {
        await store.commit({
          sessionId: SID,
          at: START + i,
          anchor: id,
          change: { kind: "discard", chunkIds: [id] },
        });
      } else {
        await store.commit({
          sessionId: SID,
          at: START + i,
          change: { kind: "rewind", to: id, source: "history" },
        });
      }
      const { entries } = await storage.scan({ prefix: PREFIX });
      expect(replay(entries.map(({ value }) => value))).toEqual(await store.read(SID));
    }
  }
});

test("A8: replaying the same ordered runs gives the same index order", async () => {
  const storage = memoryStorage();
  const store = createStore(storage, WRITER);
  await store.commit({ ...buffer("D"), seen: ["B", "D"].map(fingerprint) });
  const warm = await store.commit({
    ...buffer("E"),
    seen: ["A", "B", "C", "D", "E"].map(fingerprint),
  });
  const { entries } = await storage.scan({ prefix: PREFIX });
  const records = entries.map(({ value }) => value);
  const expected = ["A", "B", "C", "D", "E"].map(fingerprint);
  const replayed = replay(records);
  expect(warm.index.entries).toEqual(expected);
  expect(replayed.index.entries).toEqual(expected);
  expect(replay(records).index).toEqual(replayed.index);
});

test("A8: rewind does not reinsert markers at or after its boundary", async () => {
  const storage = memoryStorage();
  const store = createStore(storage, WRITER);
  await store.commit({ ...buffer("D"), seen: ["B", "C", "D"].map(fingerprint) });
  const rewound = await store.commit({
    sessionId: SID,
    at: START + 1,
    seen: ["A", "C", "D"].map(fingerprint),
    change: { kind: "rewind", to: "C", source: "history" },
  });
  const { entries } = await storage.scan({ prefix: PREFIX });
  expect(rewound.index.entries).toEqual(["B", "A"].map(fingerprint));
  expect(replay(entries.map(({ value }) => value)).index).toEqual(rewound.index);
});

test("A8: an unknown marker appends as a new entry in run order", () => {
  const result = replay([
    { ...envelope(0, "B"), ...chunk("B"), kind: "chunk" },
    {
      ...envelope(1, "C"),
      ...chunk("C"),
      kind: "chunk",
      seen: ["A", "X", "C"].map(fingerprint),
    },
  ]);
  expect(result.index.entries).toEqual(["B", "A", "X", "C"].map(fingerprint));
});

test("B57: rewind keeps index positions from removed records before its canonical boundary", async () => {
  const storage = memoryStorage();
  const store = createStore(storage, WRITER);
  await store.commit({
    ...buffer("u3"),
    seen: [
      ["u1", "user", START],
      ["u2", "assistant", START + 1],
      ["u3", "user", START + 2],
    ],
  });
  const rewound = await store.commit({
    sessionId: SID,
    at: START + 5,
    change: { kind: "rewind", to: "u2", source: "history" },
  });
  expect([...rewound.index.pos.keys()]).toEqual(["u1"]);
  expect(rewound.engine.buffered).toEqual([]);
  expect(await createStore(storage).read(SID)).toEqual(rewound);
});

test("B58: a restart restores the identical OM block", async () => {
  const storage = memoryStorage();
  const before = createStore(storage);
  await before.commit(buffer("u1"));
  const initial = await before.commit(activate("u1"));
  await before.commit(buffer("u2"));
  const restored = await createStore(storage).read(SID);
  const transcript = { units: [], entries: [], unitsById: new Map() };
  const block = (snapshot: typeof initial) =>
    createProjection(timeFormats("UTC").day)(transcript, snapshot, START).messages;
  expect(JSON.stringify(block(initial))).toContain("Receipt u1");
  expect(JSON.stringify(block(restored))).toBe(JSON.stringify(block(initial)));
  expect(restored.engine.buffered.map(({ id }) => id)).toEqual(["u2"]);
});

test("B59: keys outside om/v1/ are never read", async () => {
  const storage = memoryStorage();
  await storage.set(`om/v0/${SID}/r/0000000000.${WRITER}`, {
    ...envelope(0),
    kind: "new-kind",
  });
  await storage.set(`om/v1/${SID}/meta`, { v: 2 });
  const store = createStore({
    ...storage,
    scan: (opts) => {
      expect(opts.prefix).toBe(PREFIX);
      return storage.scan(opts);
    },
  });
  expect((await store.read(SID)).index.entries).toEqual([]);
  await store.commit(buffer("u1"));
  expect((await storage.scan({ prefix: PREFIX })).entries[0]?.key).toMatch(
    /\/0000000000\.[0-9a-f]{8}$/,
  );
});

test("B57: memory storage copies JSON, pages exclusively, and sorts as SQLite", async () => {
  const storage = memoryStorage();
  const value = { items: [1] };
  await storage.set("p/😀", value);
  value.items.push(2);
  await storage.set("p/\uE000", null);
  await storage.set("other", true);
  expect(await storage.get("p/😀")).toEqual({ items: [1] });
  const first = await storage.scan({ prefix: "p/", limit: 0 });
  expect(first).toEqual({ entries: [{ key: "p/\uE000", value: null }], next: "p/\uE000" });
  expect(await storage.scan({ prefix: "p/", after: first.next })).toEqual({
    entries: [{ key: "p/😀", value: { items: [1] } }],
  });
  await storage.remove("p/😀");
  expect(await storage.get("p/😀")).toBeUndefined();
});
