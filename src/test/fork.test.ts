import { expect, test } from "vitest";
import { type ContextHost, isSessionID, type RowFact, type SessionID } from "../host.ts";
import type { ForkBoundary } from "../records.ts";
import { createStore, memoryStorage } from "../store.ts";
import type { RequestMessage } from "../units.ts";
import { bulk, fixture, MODEL, SID } from "./context-fixtures.ts";

function sid(id: string): SessionID {
  if (isSessionID(id)) return id;
  throw new Error(`Invalid fixture session: ${id}`);
}
const FORK = sid("ses_fork");
const NESTED = sid("ses_nested");

function block(messages: readonly RequestMessage[]) {
  const part = messages[0]?.content[0];
  return part?.type === "text" && part.text.startsWith("<observational-memory>")
    ? part.text
    : undefined;
}

function forkFixture(options: Parameters<typeof fixture>[0] = {}) {
  const forks = new Map<SessionID, { source: SessionID; boundary: ForkBoundary }>();
  const rows = new Map<SessionID, Map<string, RowFact>>();
  const messages = new Map<SessionID, RequestMessage[]>();
  let serial = 0;
  const f = fixture({
    ...options,
    host: {
      rows: async (id) => rows.get(id) ?? new Map(),
      forkOf: async (id) => forks.get(id),
      ...options.host,
    } satisfies Partial<ContextHost>,
  });
  rows.set(SID, f.rows);
  messages.set(SID, f.raw);
  return {
    ...f,
    get now() {
      return f.now;
    },
    async publish(id: string, unitIds: string[], todo?: string) {
      await f.buffer(id, unitIds, 100);
      await f.store.commit({
        sessionId: SID,
        anchor: f.raw.at(-1)?.id ?? "fixture",
        at: f.now,
        change: {
          kind: "activate",
          chunkIds: [id],
          trigger: "block",
          visibleUnits: [],
          hostState: todo
            ? {
                asOf: new Date(f.now).toISOString(),
                todos: [{ content: todo, status: "pending" }],
              }
            : undefined,
        },
      });
      return block((await f.send()).messages);
    },
    copy(child: SessionID, source: SessionID, boundary: ForkBoundary, units: readonly string[]) {
      const prefix = `msg_${String(++serial).padStart(26, "a")}`;
      const sourceRows = rows.get(source);
      const sourceMessages = messages.get(source) ?? [];
      const mapped = new Map(units.map((id, i) => [id, `${prefix}_${i}`]));
      forks.set(child, { source, boundary });
      rows.set(
        child,
        new Map(
          units.flatMap((id) => {
            const alias = mapped.get(id);
            const fact = sourceRows?.get(id);
            return fact && alias ? [[alias, fact]] : [];
          }),
        ),
      );
      messages.set(
        child,
        sourceMessages.flatMap((item) => {
          const id = item.id && mapped.get(item.id);
          return id ? [{ ...item, id }] : [];
        }),
      );
      return { mapped, rows: rows.get(child), messages: messages.get(child) ?? [] };
    },
    async request(sessionID: SessionID) {
      return f.send({ sessionID, messages: messages.get(sessionID) ?? [] });
    },
  };
}

async function twoBlocks(f = forkFixture()) {
  const ask = f.user("first request");
  f.advance(10);
  const answer = f.assistant("first answer");
  const first = await f.publish("alpha", [answer], "Todo at the first boundary");
  expect(first).toContain("Memory alpha");
  f.advance(10);
  const next = f.user("second request");
  f.advance(10);
  const last = f.assistant("second answer");
  const second = await f.publish("beta", [last], "Todo at the second boundary");
  expect(second).toContain("Memory beta");
  return { f, ask, answer, next, last, first, second };
}

test.each(["before", "through"] as const)(
  "B52: fork at a boundary carries the boundary's memory (%s)",
  async (type) => {
    const { f, ask, answer, next, last, first, second } = await twoBlocks();
    const before = type === "before";
    const source = [...f.store.records(SID)];
    const fork = f.copy(
      FORK,
      SID,
      { type, messageID: before ? next : last },
      before ? [ask, answer] : [ask, answer, next, last],
    );
    await f.fork(FORK);
    const projected = await f.request(FORK);
    expect(block(projected.messages)).toBe(before ? first : second);
    expect(block(projected.messages)).toContain(
      before ? "Todo at the first boundary" : "Todo at the second boundary",
    );
    expect(projected.messages.map(({ id }) => id)).toContain(fork.mapped.get(ask));
    expect(projected.messages.map(({ id }) => id)).not.toContain(fork.mapped.get(answer));
    expect(f.store.records(SID)).toEqual(source);
    await f.fork(FORK);
    expect(f.store.records(FORK).map(({ kind }) => kind)).toEqual(["fork"]);
  },
);

function checkpoint(f: ReturnType<typeof forkFixture>) {
  f.advance(10);
  const id = f.user("Compaction summary", "injected");
  f.rows.set(id, { kind: "injected", type: "compaction", goal: false, createdAt: f.now });
  return id;
}

test("B52: a compacted fork projects the source's block at the fork point", async () => {
  const { f, last } = await twoBlocks();
  const c = checkpoint(f);
  f.advance(10);
  const post = f.user();
  const before = await f.publish("gamma", [post]);
  expect(before).toContain("Memory beta");
  f.copy(FORK, SID, { type: "through", messageID: post }, [c, post]);
  await f.fork(FORK);
  expect(block((await f.request(FORK)).messages)).toBe(before);
  const state = await f.store.read(FORK);
  expect(state.aliases.size).toBe(2);
  expect(state.index.pos.has(last)).toBe(true);
  expect(state.live).toHaveLength(6);
});

test("B52: compact then fork before the next OM write carries the source memory", async () => {
  const { f, second } = await twoBlocks();
  const c = checkpoint(f);
  f.copy(FORK, SID, { type: "through", messageID: c }, [c]);
  await f.fork(FORK);
  const state = await f.store.read(FORK);
  expect(state.aliases.size).toBe(0);
  expect(state.live).toHaveLength(4);
  expect(block((await f.request(FORK)).messages)).toBe(second);
});

test("B52: a fork before a checkpoint binds rows outside the source window", async () => {
  const { f, ask, answer, next, last, second } = await twoBlocks();
  const c = checkpoint(f);
  f.copy(FORK, SID, { type: "before", messageID: c }, [ask, answer, next, last]);
  for (const id of f.rows.keys()) if (id !== c) f.rows.delete(id);
  await f.fork(FORK);
  expect((await f.store.read(FORK)).aliases.size).toBe(4);
  expect(block((await f.request(FORK)).messages)).toBe(second);
});

test("B52: a model switch backfills a hidden assistant before an indexed row and preserves the fork", async () => {
  const storage = memoryStorage();
  const f = forkFixture({ storage });
  f.advance(10);
  const a = f.assistant();
  f.raw[0] = {
    id: a,
    role: "assistant",
    content: [{ type: "reasoning", text: "", providerMetadata: { original: { proof: "native" } } }],
  };
  f.advance(-5);
  const b = f.assistant();
  const draft = (id: string) => ({
    id,
    unitIds: [],
    observations: `- Memory ${id}.`,
    observationTokens: 10,
    messageTokens: 6_000,
    range: `${b}:${b}`,
  });
  await f.store.commit({
    sessionId: SID,
    at: f.now,
    anchor: b,
    seen: [[b, "assistant", f.now]],
    change: { kind: "buffer", chunk: draft("B") },
  });
  await f.store.commit({
    sessionId: SID,
    at: f.now,
    anchor: b,
    change: { kind: "activate", chunkIds: ["B"], trigger: "threshold", visibleUnits: [] },
  });
  await f.store.commit({
    sessionId: SID,
    at: f.now,
    anchor: b,
    change: { kind: "buffer", chunk: draft("ready") },
  });
  expect(block((await f.send({ messages: f.raw.slice(1) })).messages)).toContain("Memory B");
  f.advance(10);
  const c = f.user(bulk(6_000));
  const other = { ...MODEL, providerID: "other" } as typeof MODEL;
  const sourceBlock = block((await f.send({ model: other })).messages);
  expect(sourceBlock).toContain("Memory B");
  expect(sourceBlock).toContain("Memory ready");

  const { mapped } = f.copy(FORK, SID, { type: "through", messageID: c }, [a, b, c]);
  await f.fork(FORK);
  expect(block((await f.request(FORK)).messages)).toBe(sourceBlock);
  const fork = await f.store.read(FORK);
  expect([...fork.aliases]).toEqual([...mapped].map(([root, child]) => [child, root]));
  const activation = f.store.records(SID).at(-1);
  expect(activation?.seen.map(([id]) => id)).toEqual([a, b, c]);

  const cold = createStore(storage);
  expect((await cold.read(SID)).index.entries.map(([id]) => id)).toEqual([a, b, c]);
  await cold.commit({
    sessionId: SID,
    at: f.now,
    change: { kind: "rewind", to: b, source: "history" },
  });
  const rewound = await createStore(storage).read(SID);
  expect(rewound.index.entries.map(([id]) => id)).toEqual([a]);
  expect(rewound.section).toBeUndefined();
});

test("B52: an in-flight assistant is not copied and records anchored on it are dropped", async () => {
  const { f, ask, answer, next, last, first } = await twoBlocks();
  f.copy(FORK, SID, { type: "through", messageID: last }, [ask, answer, next]);
  await f.fork(FORK);
  expect(block((await f.request(FORK)).messages)).toBe(first);
  expect((await f.store.read(FORK)).lastAnchor).toBe(next);
});

test("B52: a failed fork hook is repaired on the first context call", async () => {
  let rejected = true;
  const { f, ask, answer, next, last, second } = await twoBlocks(
    forkFixture({
      store: (store) => ({
        ...store,
        commit(input, onReload) {
          if (input.change.kind === "fork" && rejected) {
            rejected = false;
            return Promise.reject(new Error("Fixture storage unavailable"));
          }
          return store.commit(input, onReload);
        },
      }),
    }),
  );
  f.copy(FORK, SID, { type: "through", messageID: last }, [ask, answer, next, last]);
  await f.fork(FORK);
  expect(f.store.records(FORK)).toEqual([]);
  expect(block((await f.request(FORK)).messages)).toBe(second);
  expect(f.store.records(FORK).map(({ kind }) => kind)).toEqual(["fork"]);
});

test("B52: disposing during a fork lookup prevents a later source bootstrap write", async () => {
  const queried = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const boundary = { type: "through" as const, messageID: "msg_last" };
  const f = fixture({
    host: {
      async forkOf(id) {
        if (id === NESTED) {
          queried.resolve();
          await release.promise;
          return { source: FORK, boundary };
        }
        if (id === FORK) return { source: SID, boundary };
      },
    },
  });
  const forked = f.fork(NESTED);
  await queried.promise;
  const disposed = f.dispose();
  release.resolve();
  await Promise.all([forked, disposed]);
  expect(f.store.records(FORK)).toEqual([]);
  expect(f.store.records(NESTED)).toEqual([]);
});

test("B52: nested forks compose aliases and inherit a flat list of reachable records", async () => {
  const { f, ask, answer, next, last, first } = await twoBlocks();
  const { mapped } = f.copy(FORK, SID, { type: "through", messageID: last }, [
    ask,
    answer,
    next,
    last,
  ]);
  await f.fork(FORK);
  const before = mapped.get(next) ?? "missing";
  const inherited = [mapped.get(ask), mapped.get(answer)].filter((id) => id !== undefined);
  f.copy(NESTED, FORK, { type: "before", messageID: before }, inherited);
  await f.fork(NESTED);
  expect(block((await f.request(NESTED)).messages)).toBe(first);
  const state = await f.store.read(NESTED);
  expect([...state.aliases.values()]).toEqual([ask, answer]);
  expect(state.ancestry.map(({ sessionID }) => sessionID)).toEqual([FORK, SID]);
  const record = f.store.records(NESTED).at(0);
  expect(record).toMatchObject({
    kind: "fork",
    records: [{ kind: "chunk", id: "alpha" }, { kind: "activation" }],
  });
});

test("B52: a fork reverted past its copied checkpoint binds late and rewinds only later records", async () => {
  const { f, ask, answer, next, last } = await twoBlocks();
  async function reflect(id: string, words: string, chunks: string[], background?: string) {
    await f.store.commit({
      sessionId: SID,
      at: f.now,
      anchor: f.raw.at(-1)?.id ?? "fixture",
      change: {
        kind: "reflect",
        visibleUnits: [],
        candidate: {
          id,
          observations: words,
          observationTokens: 10,
          basis: { chunkIds: chunks, reflectionId: background },
        },
      },
    });
  }
  await reflect("earlier", "Earlier reflection", ["alpha", "beta"]);
  const earlier = block((await f.send()).messages);
  const c = checkpoint(f);
  f.advance(10);
  const post = f.user();
  await f.publish("gamma", [post]);
  await reflect("later", "Later reflection", ["gamma"], "earlier");
  const later = block((await f.send()).messages);
  const copy = f.copy(FORK, SID, { type: "through", messageID: post }, [
    ask,
    answer,
    next,
    last,
    c,
    post,
  ]);
  const full = [...copy.messages];
  copy.messages.splice(0, 4);
  const hidden = new Map(copy.rows);
  for (const message of full.slice(0, 4)) if (message.id) copy.rows?.delete(message.id);
  await f.fork(FORK);
  expect(block((await f.request(FORK)).messages)).toBe(later);
  copy.messages.splice(0, copy.messages.length, ...full.slice(0, 4));
  copy.rows?.clear();
  for (const [id, fact] of hidden)
    if (id !== copy.mapped.get(c) && id !== copy.mapped.get(post)) copy.rows?.set(id, fact);
  expect(block((await f.request(FORK)).messages)).toBe(earlier);
  const state = await f.store.read(FORK);
  expect(state.ancestry.map(({ sessionID }) => sessionID)).toEqual([SID]);
  expect(state.section?.reflection?.id).toBe("earlier");
  expect(f.store.records(FORK).at(-1)).toMatchObject({ kind: "rewind", to: c, source: "history" });
});
