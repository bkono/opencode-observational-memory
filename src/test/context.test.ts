import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setImmediate } from "node:timers/promises";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { expect, test, vi } from "vitest";
import { BUFFER_WAIT_MS, omittedUnitIds } from "../engine/index.ts";
import { type Attempt, ChainError } from "../models.ts";
import type { Observed, ObserveInput } from "../observer.ts";
import type { ReflectInput } from "../reflector.ts";
import { createStore, memoryStorage, type ObservationText, replay } from "../store.ts";
import type { RequestMessage } from "../units.ts";
import {
  bulk,
  bytes,
  CHILD,
  fixture,
  flushWork,
  MINUTE,
  MODEL,
  requestEvent,
  rng,
  SID,
  text,
} from "./context-fixtures.ts";
import { assistant, user } from "./engine-fixtures.ts";

const OTHER = { ...MODEL, providerID: "other" } as typeof MODEL;
const OTHER_MODEL = { ...MODEL, id: "other-model" } as typeof MODEL;
const hasOM = (messages: readonly RequestMessage[]) => {
  const first = messages[0]?.content[0];
  return first?.type === "text" && first.text.startsWith("<observational-memory>");
};

function hookCpuMs(start: ReturnType<typeof process.threadCpuUsage>) {
  const { user, system } = process.threadCpuUsage(start);
  return (user + system) / 1_000;
}

async function expectNoWait(context: Promise<void>) {
  const settled = await Promise.race([context.then(() => true), setImmediate(false)]);
  expect(settled, "context must settle before setImmediate").toBe(true);
}

test("a hung observer leaves every call below 50 ms over 54k tool tokens", async () => {
  const signals: AbortSignal[] = [];
  const f = fixture({
    observer: {
      available: () => true,
      run: ({ signal }) => {
        signals.push(signal);
        return new Promise(() => {});
      },
    },
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] });
  try {
    const timings: number[] = [];
    const send = async () => {
      const event = requestEvent(f.raw);
      const started = process.threadCpuUsage();
      await expectNoWait(f.context(event));
      timings.push(hookCpuMs(started));
      expect(event.messages).toEqual(f.raw);
    };
    f.user();
    await send();
    for (let i = 0; i < 9; i++) {
      f.tool(6_000);
      await send();
      await flushWork();
    }
    expect(Math.max(...timings)).toBeLessThan(50);
    expect(signals).toHaveLength(1);
    expect(f.store.records(SID)).toEqual([]);
  } finally {
    f.dispose();
    vi.useRealTimers();
  }
  expect(signals[0]?.aborted).toBe(true);
});

const pathologicalToolResults = [
  { name: "8,192 x characters", result: () => "x".repeat(8_192) },
  { name: "8,192 spaces", result: () => " ".repeat(8_192) },
  { name: "8,192 newlines", result: () => "\n".repeat(8_192) },
  { name: "32 KiB of one character", result: () => "a".repeat(32_768) },
  {
    name: "32 distinct CJK characters repeated 256 times",
    result: () =>
      Array.from("天地玄黃宇宙洪荒日月盈昃辰宿列張寒來暑往秋收冬藏閏餘成歲律呂調陽", (char) =>
        char.repeat(256),
      ).join(""),
  },
  {
    name: "32,770 unbroken CJK characters",
    result: () =>
      "清晨六點菜市場剛剛開門賣豆腐的阿姨把熱氣騰騰的豆漿倒進大桶幾個趕早班的工人站在門廊下喝完才離開"
        .repeat(1_000)
        .slice(0, 32_770),
  },
  {
    name: "64 KiB of base64",
    result: () =>
      Buffer.concat(
        Array.from({ length: 768 }, (_, i) => createHash("sha512").update(String(i)).digest()),
      ).toString("base64"),
  },
  {
    name: "a long minified JS line",
    result: () =>
      "function(t){return{status:t.ready?200:503,rows:t.items.map(({id,name})=>({id,name}))}};".repeat(
        600,
      ),
  },
];

test.each(pathologicalToolResults)(
  "cold hook stays below 50 ms for $name",
  async ({ name, result }) => {
    const run = vi.fn(() => new Promise<ObservationText>(() => {}));
    const f = fixture({ observer: { available: () => true, run } });
    try {
      f.user();
      f.tool(7_000);
      f.tool(result());
      const event = requestEvent(f.raw);
      const cpuStart = process.threadCpuUsage();
      await expectNoWait(f.context(event));
      const cpuMs = hookCpuMs(cpuStart);
      console.info("Cold tool result:", JSON.stringify({ name, cpuMs }));
      expect(f.lastFailure(SID)).toBeUndefined();
      expect(event.messages).toEqual(f.raw);
      expect(run).not.toHaveBeenCalled();
      expect(f.store.records(SID)).toEqual([]);
      expect(cpuMs).toBeLessThan(50);
      await flushWork();
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      f.dispose();
    }
  },
);

test("a large activated prefix leaves cold and warm hook calls below 50 ms", async () => {
  const run = vi.fn(() => new Promise<ObservationText>(() => {}));
  const f = fixture({ observer: { available: () => true, run } });
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] });
  try {
    const ask = f.user("keep this request");
    const prefix = Array.from({ length: 100 }, () => f.tool(6_000));
    const tail = f.tool(6_001);
    await f.buffer("activated", prefix, 600_000);
    await f.store.commit({
      sessionId: SID,
      anchor: tail,
      at: f.now,
      change: {
        kind: "activate",
        chunkIds: ["activated"],
        trigger: "threshold",
        visibleUnits: [user(ask), assistant(tail)],
      },
    });
    const times = [];
    for (const lane of ["cold", "warm"]) {
      const event = requestEvent(f.raw);
      const wallStart = performance.now();
      const cpuStart = process.threadCpuUsage();
      await expectNoWait(f.context(event));
      times.push({ lane, cpuMs: hookCpuMs(cpuStart), wallMs: performance.now() - wallStart });
      expect(hasOM(event.messages)).toBe(true);
      expect(event.messages.slice(1)).toEqual([f.raw[0], ...f.raw.slice(-2)]);
      await flushWork();
    }
    expect(run).toHaveBeenCalledTimes(1);
    console.info("600k activated prefix:", JSON.stringify(times));
    for (const { lane, cpuMs } of times) expect(cpuMs, lane).toBeLessThan(50);
  } finally {
    f.dispose();
    vi.useRealTimers();
  }
});

function mediaResult(index: number) {
  const mime = "image/png";
  const data = Buffer.alloc(1_536 * 1_024, index + 1).toString("base64");
  return {
    type: "content",
    value: [{ type: "file", mime, uri: `data:${mime};base64,${data}` }],
  } as const;
}

async function timeMediaHook(f: ReturnType<typeof fixture>, lane: string) {
  const event = requestEvent(f.raw);
  const input = event.messages;
  const cpuStart = process.threadCpuUsage();
  const wallStart = performance.now();
  await expectNoWait(f.context(event));
  const wallMs = performance.now() - wallStart;
  const cpuMs = hookCpuMs(cpuStart);
  expect(f.lastFailure(SID)).toBeUndefined();
  return { input, messages: event.messages, timing: { lane, wallMs, cpuMs } };
}

test("32 activated 2 MiB tool attachments leave the hook below 50 ms", async () => {
  const f = fixture();
  try {
    const prefix = Array.from({ length: 32 }, (_, i) => f.tool(mediaResult(i)));
    const ask = f.user("next");
    await f.buffer("media", prefix, 8_192);
    await f.store.commit({
      sessionId: SID,
      anchor: ask,
      at: f.now,
      change: {
        kind: "activate",
        chunkIds: ["media"],
        trigger: "threshold",
        visibleUnits: [user(ask)],
      },
    });
    const timings = [];
    for (const lane of ["cold", "repeat", "repeat", "repeat", "repeat"]) {
      const { messages, timing } = await timeMediaHook(f, lane);
      timings.push(timing);
      expect(hasOM(messages)).toBe(true);
      expect(messages.slice(1)).toEqual(f.raw.slice(-1));
    }
    console.info("Activated media:", JSON.stringify(timings));
    expect(Math.max(...timings.map(({ wallMs }) => wallMs))).toBeLessThan(50);
  } finally {
    f.dispose();
  }
});

test.each([1, 8, 32])(
  "%i pending 2 MiB tool attachments leave the hook below 50 ms",
  async (count) => {
    const timings = [];
    for (let trial = 0; trial < 5; trial++) {
      const f = fixture();
      try {
        for (let i = 0; i < count; i++) f.tool(mediaResult(i));
        f.user("next");
        for (const lane of ["cold", "repeat"]) {
          const { input, messages, timing } = await timeMediaHook(f, lane);
          timings.push(timing);
          expect(messages).toBe(input);
          expect(f.store.records(SID)).toEqual([]);
        }
      } finally {
        f.dispose();
      }
    }
    console.info(`Pending media (${count}):`, JSON.stringify(timings));
    expect(Math.max(...timings.map(({ wallMs }) => wallMs))).toBeLessThan(50);
  },
);

test("overlapping provider changes both project memory and activate once", async () => {
  const f = fixture();
  const ask = f.user(bulk(6_000));
  const reply = f.assistant();
  f.user("next");
  await f.buffer("history", [ask, reply], 6_001);
  const [first, second] = await Promise.all([f.send({ model: OTHER }), f.send({ model: OTHER })]);
  expect(hasOM(first.messages)).toBe(true);
  expect(hasOM(second.messages)).toBe(true);
  expect(bytes(second.messages)).toEqual(bytes(first.messages));
  expect(f.store.records(SID).filter(({ kind }) => kind === "activation")).toHaveLength(1);
});

test("overlapping growing requests preserve arrival order and keep the observer running", async () => {
  const parent = Promise.withResolvers<undefined>();
  const parentOf = vi.fn(async () => undefined).mockReturnValueOnce(parent.promise);
  const signals: AbortSignal[] = [];
  const f = fixture({
    host: { parentOf },
    observer: {
      available: () => true,
      run: ({ signal }) => {
        signals.push(signal);
        return new Promise(() => {});
      },
    },
  });
  try {
    const completed: string[] = [];
    f.user();
    const first = f.send().then(() => completed.push("first"));
    f.assistant(bulk(7_000));
    const second = f.send().then(() => completed.push("second"));
    await flushWork();
    parent.resolve(undefined);
    await Promise.all([first, second]);
    await flushWork();
    expect(signals.map(({ aborted }) => aborted)).toEqual([false]);
    expect(completed).toEqual(["first", "second"]);
  } finally {
    f.dispose();
  }
});

test("B17: a detached observation can commit while the backstop turn waits for it", async () => {
  const pending = Promise.withResolvers<ObservationText>();
  const run = vi.fn(() => pending.promise);
  const f = fixture({ observer: { available: () => true, run } });
  try {
    f.assistant(bulk(6_001));
    await f.send();
    await flushWork();
    f.assistant(bulk(54_001));
    const waiting = f.send();
    await flushWork();
    expect(f.store.records(SID)).toEqual([]);
    pending.resolve({ observations: "buffer settled", observationTokens: 50 });
    expect(hasOM((await waiting).messages)).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(f.store.records(SID).map(({ kind }) => kind)).toEqual(["chunk", "activation"]);
  } finally {
    f.dispose();
  }
});

test("an in-flight observation cannot commit after a unit disappears", async () => {
  const pending = Promise.withResolvers<ObservationText>();
  const started = Promise.withResolvers<AbortSignal>();
  const f = fixture({
    observer: {
      available: () => true,
      run: ({ signal }) => {
        started.resolve(signal);
        return pending.promise;
      },
    },
  });
  try {
    f.user();
    f.assistant(bulk(6_001));
    await f.send();
    const signal = await started.promise;
    f.raw.pop();
    await f.send();
    pending.resolve({ observations: "removed assistant", observationTokens: 50 });
    await flushWork();
    expect(f.store.records(SID)).toEqual([]);
    expect(signal.aborted).toBe(true);
  } finally {
    f.dispose();
  }
});

test("an activated tool result stays omitted after its unit disappears and comes back", async () => {
  const f = fixture();
  f.user();
  const owner = f.tool(7_000);
  const ownerIndex = f.raw.length - 2;
  const reply = f.assistant(bulk(500));
  f.user("next");
  await f.buffer("history", [owner], 7_000);
  await f.buffer("later", [reply], 500);
  const first = await f.send({ model: OTHER });
  expect(hasOM(first.messages)).toBe(true);
  expect(first.messages.slice(1)).toEqual([f.raw[0], ...f.raw.slice(ownerIndex + 2)]);
  const records = f.store.records(SID);
  expect(records.at(-1)).toMatchObject({ kind: "activation", chunkIds: ["history"] });
  const absent = f.raw.filter((_, i) => i !== ownerIndex && i !== ownerIndex + 1);
  expect(bytes((await f.send({ model: OTHER, messages: absent })).messages)).toEqual(
    bytes(first.messages),
  );
  expect(bytes((await f.send({ model: OTHER })).messages)).toEqual(bytes(first.messages));
  expect(f.store.records(SID)).toEqual(records);
  const { engine } = await f.store.read(SID);
  expect(omittedUnitIds(engine)).toContain(owner);
  expect(engine.buffered.map(({ id }) => id)).toEqual(["later"]);
});

test("a buffered unit that disappears cannot revive when the entire request is restored", async () => {
  const f = fixture();
  try {
    const id = f.assistant(bulk(7_000));
    await f.buffer("missing", [id], 7_000);
    const original = f.raw.pop();
    if (!original) throw new Error("Missing original assistant");
    await f.send();
    f.raw.push(original);
    f.assistant(bulk(24_000));
    expect(hasOM((await f.send()).messages)).toBe(false);
    expect((await f.store.read(SID)).engine.buffered).toEqual([]);
  } finally {
    f.dispose();
  }
});

test("presence and buffering interleavings keep coverage unique and replayable", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  const witnessed = new Set<string>();
  try {
    for (let seed = 1; seed <= 12; seed++) {
      const random = rng(seed);
      const landings: Array<() => void> = [];
      const f = fixture({
        observer: {
          available: () => true,
          run: ({ mode, signal }) => {
            const result = { observations: "observed", observationTokens: 50 };
            if (mode === "block") return Promise.resolve(result);
            const work = Promise.withResolvers<ObservationText>();
            landings.push(() => {
              if (!signal.aborted) witnessed.add("landing");
              work.resolve(result);
            });
            return work.promise;
          },
        },
      });
      try {
        f.assistant(bulk(7_000));
        for (let step = 0; step < 40; step++) {
          const action = random();
          if (action < 0.35) {
            f.assistant(bulk(6_100 + Math.floor(random() * 1_000)));
            witnessed.add("append");
          } else if (action < 0.5 && f.raw.length > 0) {
            f.raw.splice(Math.floor(random() * f.raw.length), 1);
            witnessed.add("disappear");
          } else if (action < 0.65 && f.raw.length > 1) {
            f.raw.length = Math.floor(random() * (f.raw.length - 1));
            witnessed.add("shrink");
          } else if (action < 0.85) {
            for (const land of landings.splice(0)) land();
            await flushWork();
          } else {
            f.user("continue");
          }
          const shaping = f.send(action >= 0.85 ? { model: OTHER } : undefined);
          await flushWork();
          await vi.advanceTimersByTimeAsync(BUFFER_WAIT_MS);
          await shaping;
          await flushWork();
          const records = f.store.records(SID);
          const snapshot = await f.store.read(SID);
          const buffered = snapshot.engine.buffered.flatMap(({ unitIds }) => unitIds);
          const published = snapshot.section?.chunks.flatMap(({ unitIds }) => unitIds) ?? [];
          const stepLabel = `seed ${seed}, step ${step}`;
          expect(f.lastFailure(SID), stepLabel).toBeUndefined();
          expect(new Set([...buffered, ...published]).size, stepLabel).toBe(
            buffered.length + published.length,
          );
          expect(replay(JSON.parse(JSON.stringify(records))), stepLabel).toEqual(snapshot);
          for (const { kind } of records) witnessed.add(kind);
        }
      } finally {
        f.dispose();
        for (const land of landings) land();
        await flushWork();
      }
    }
  } finally {
    vi.useRealTimers();
  }
  expect(witnessed).toEqual(
    new Set(["append", "disappear", "shrink", "landing", "chunk", "discard", "activation"]),
  );
});

test.each([false, true])(
  "B19: discarding a chunk does not roll back its latest hint (reflection=%s)",
  async (reflected) => {
    const f = fixture();
    const ask = f.user();
    const owner = f.assistant(bulk(7_000));
    const anchor = f.user("next");
    if (reflected) {
      await f.buffer("earlier", [ask], 10);
      await f.store.commit({
        sessionId: SID,
        anchor,
        at: f.now,
        change: { kind: "activate", chunkIds: ["earlier"], trigger: "threshold", visibleUnits: [] },
      });
      await f.store.commit({
        sessionId: SID,
        anchor,
        at: f.now,
        change: {
          kind: "reflect",
          visibleUnits: [],
          candidate: {
            id: "reflected",
            basis: { chunkIds: ["earlier"] },
            observations: "- Reflected history",
            observationTokens: 10,
            task: "reflected task",
            suggestion: "reflected suggestion",
          },
        },
      });
    }
    await f.buffer("stale", [owner], 7_000, 100, {
      task: "stale task",
      suggestion: "stale suggestion",
    });
    await f.send({ messages: f.raw.slice(0, -1).filter(({ id }) => id !== owner) });
    await f.buffer("replacement", [owner], 7_000, 100, {});

    const shaped = await f.send({ model: OTHER });
    const memory = JSON.stringify(shaped.messages[0]);
    const records = f.store.records(SID);
    expect(records.at(-1)).toMatchObject({
      kind: "activation",
      chunkIds: ["replacement"],
    });
    expect(hasOM(shaped.messages)).toBe(true);
    expect(memory).toContain("stale task");
    expect(memory).toContain("stale suggestion");
    const snapshot = await f.store.read(SID);
    expect(snapshot.section).toMatchObject({ task: "stale task", suggestion: "stale suggestion" });
    expect(replay(JSON.parse(JSON.stringify(records)))).toEqual(snapshot);
  },
);

test("B17: the backstop retires its timed-out buffer before blocking and drops late outcomes", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const late = Promise.withResolvers<ObservationText>();
  const seen: { mode: string; signal: AbortSignal }[] = [];
  const f = fixture({
    observer: {
      available: () => true,
      run: ({ mode, signal }) => {
        seen.push({ mode, signal });
        return mode === "buffer"
          ? late.promise
          : Promise.resolve({ observations: "blocking result", observationTokens: 100 });
      },
    },
  });
  try {
    f.assistant(bulk(6_001));
    await f.send();
    await flushWork();
    expect(seen.map(({ mode }) => mode)).toEqual(["buffer"]);
    f.assistant(bulk(54_001));
    const blocking = f.send();
    await flushWork();
    expect(seen.map(({ mode }) => mode)).toEqual(["buffer"]);
    await vi.advanceTimersByTimeAsync(BUFFER_WAIT_MS);
    expect(hasOM((await blocking).messages)).toBe(true);
    expect(seen.map(({ mode }) => mode)).toEqual(["buffer", "block"]);
    expect(seen[0]?.signal.aborted).toBe(true);
    const committed = f.store.records(SID);
    expect(committed.map(({ kind }) => kind)).toEqual(["chunk", "activation"]);
    late.resolve({ observations: "late result", observationTokens: 50 });
    await flushWork();
    expect(f.store.records(SID)).toEqual(committed);
  } finally {
    f.dispose();
    vi.useRealTimers();
  }
});

test("B30/B31/B40: the head layout preserves bytes and tool ownership around id-less messages", async () => {
  const f = fixture();
  const checkpoint = f.user("checkpoint", "injected");
  const reminder: RequestMessage = { role: "user", content: [text("goal reminder")] };
  const early: RequestMessage = { role: "system", content: [text("early instructions")] };
  const late: RequestMessage = { role: "system", content: [text("later instructions")] };
  const limit: RequestMessage = { role: "assistant", content: [text("step limit")] };
  f.raw.push(reminder);
  const old = f.tool(1, early);
  f.advance(MINUTE);
  f.rows.set(old, {
    kind: "assistant",
    provider: MODEL.providerID,
    createdAt: f.now - MINUTE,
    completedAt: f.now,
    failed: false,
  });
  f.advance(10 * MINUTE);
  const ask = f.user("person's request");
  f.raw.push(late);
  const goal = f.user("goal objective", "injected", true);
  const omitted = f.tool(2);
  const kept = f.tool(3, { role: "system", content: [text("between the kept call and result")] });
  f.raw.push(limit);
  await f.buffer("history", [checkpoint, old, ask, goal, omitted], 200);
  await f.store.commit({
    sessionId: SID,
    anchor: kept,
    at: f.now,
    change: {
      kind: "activate",
      chunkIds: ["history"],
      trigger: "threshold",
      visibleUnits: [user(ask), user(goal, 10, { injected: true, goal: true }), assistant(kept)],
    },
  });

  const first = await f.send();
  expect(first.messages.slice(1, 3)).toEqual([reminder, early]);
  const original = JSON.stringify(first.messages);
  const golden = readFileSync(new URL("./fixtures/phase2-head.json", import.meta.url), "utf8");
  expect(original).toBe(JSON.stringify(JSON.parse(golden)));
  Object.assign(first.messages[0]?.content[0] ?? {}, { text: "later hook edited the OM message" });
  expect(JSON.stringify((await f.send()).messages)).toBe(original);
  expect(replay(JSON.parse(JSON.stringify(f.store.records(SID))))).toEqual(await f.store.read(SID));
});

test("host goal and step-limit rewrites pass through without memory", async () => {
  const f = fixture();
  f.user();
  f.assistant();
  const reminder: RequestMessage = { role: "user", content: [text("goal reminder")] };
  const limit: RequestMessage = { role: "assistant", content: [text("step limit")] };
  for (const messages of [
    f.raw,
    [...f.raw.slice(0, 1), reminder, ...f.raw.slice(1), limit],
    f.raw,
  ]) {
    const event = requestEvent(messages);
    const input = event.messages;
    const before = structuredClone(event);
    await f.context(event);
    expect(event).toStrictEqual(before);
    expect(event.messages).toBe(input);
  }
});

test("B32/B40: with memory, a host rewrite preserves the order and bytes of surviving messages", async () => {
  const f = fixture();
  const old = f.user(bulk(6_000));
  const reply = f.assistant();
  f.user("new request");
  await f.buffer("history", [old, reply], 6_001);
  const first = await f.send({ model: OTHER });
  const head = bytes(first.messages.slice(0, 1));
  expect(hasOM(first.messages)).toBe(true);
  const reminder: RequestMessage = { role: "user", content: [text("goal reminder")] };
  const limit: RequestMessage = { role: "assistant", content: [text("step limit")] };
  const tail = f.raw.slice(-1);
  for (const edit of [[...f.raw.slice(0, 1), reminder, ...f.raw.slice(1), limit], f.raw]) {
    const event = await f.send({ model: OTHER, messages: edit.slice() });
    const expectedTail = edit === f.raw ? tail : [reminder, ...tail, limit];
    expect(bytes(event.messages)).toEqual([...head, ...bytes(expectedTail)]);
  }
});

test("an emitted unit never gains a marker after its time resolves", async () => {
  const f = fixture();
  f.assistant();
  f.advance(11 * MINUTE);
  const knownLater = f.user();
  f.rows.delete(knownLater);
  const before = await f.send();
  f.rows.set(knownLater, { kind: "request", goal: false, createdAt: f.now });
  f.assistant();
  expect(bytes((await f.send()).messages.slice(0, before.messages.length))).toEqual(
    bytes(before.messages),
  );
});

test("a missing user fact resolves to synthetic before the next activation pins units", async () => {
  const f = fixture();
  const ask = f.user(bulk(6_000));
  const injected = f.user("completed in the background", "injected");
  f.rows.delete(injected);
  const reply = f.assistant();
  expect((await f.send()).messages).toEqual(f.raw);
  f.rows.set(injected, { kind: "injected", type: "synthetic", goal: false, createdAt: f.now });
  const anchor = f.user("wake", "injected");
  await f.buffer("history", [ask, injected, reply], 6_050);
  const { messages } = await f.send({ model: OTHER });
  expect(hasOM(messages)).toBe(true);
  expect(messages.flatMap(({ id }) => id ?? [])).toEqual([ask, anchor]);
});

test("a missing assistant fact resolves to failed and releases the safe prefix", async () => {
  const run = vi.fn(async () => ({ observations: "recovered", observationTokens: 100 }));
  const f = fixture({ observer: { available: () => true, run } });
  const id = "failed-assistant";
  f.raw.push({
    id,
    role: "assistant",
    content: [
      text(bulk(6_100)),
      { type: "tool-call", name: "read", id: "aborted-call", input: {} },
    ],
  });
  await f.send();
  await flushWork();
  expect(run).not.toHaveBeenCalled();
  f.rows.set(id, {
    kind: "assistant",
    provider: MODEL.providerID,
    createdAt: f.now,
    failed: true,
  });
  await f.send();
  await flushWork();
  expect(run).toHaveBeenCalledTimes(1);
  expect(f.store.records(SID).at(-1)).toMatchObject({ kind: "chunk", unitIds: [id] });
});

test("child events lose only om_recall and a failed parent lookup is not cached", async () => {
  const parent = vi.fn().mockRejectedValueOnce(new Error("lookup failed")).mockResolvedValue(SID);
  const rows = vi.fn(async () => new Map());
  const f = fixture({ host: { parentOf: parent, rows } });
  f.user();
  const tools = { om_recall: { description: "recall", input: {} } };
  const event = requestEvent(f.raw, {
    sessionID: CHILD,
    tools: { ...tools, other: tools.om_recall },
  });
  const before: SessionContext = structuredClone(event);
  await f.context(event);
  expect(event).toStrictEqual(before);
  expect(f.lastFailure(CHILD)).toMatchObject({ stage: "gate", code: "PARENT_LOOKUP_FAILED" });
  await f.context(event);
  delete before.tools.om_recall;
  expect(event).toStrictEqual(before);
  await f.context(event);
  expect(event).toStrictEqual(before);
  expect(parent).toHaveBeenCalledTimes(2);
  expect(rows).not.toHaveBeenCalled();
});

test("a store rejection after a successful block fails open instead of starting model backoff", async () => {
  let fail = false;
  const run = vi.fn(
    async (): Promise<ObservationText> => ({
      observations: "model succeeded",
      observationTokens: 50,
    }),
  );
  const f = fixture({
    observer: { available: () => fail, run },
    store: (store) => ({
      ...store,
      commit: (input, onReload) =>
        fail && input.change.kind === "buffer"
          ? Promise.reject(new Error("private store details"))
          : store.commit(input, onReload),
    }),
  });
  const ask = f.user(bulk(5_000));
  const history = f.assistant(bulk(1_000));
  const anchor = f.user("next");
  await f.buffer("history", [ask, history], 6_000);
  expect(hasOM((await f.send({ model: OTHER })).messages)).toBe(true);
  fail = true;
  f.assistant(bulk(60_001));
  const event = requestEvent(f.raw, { model: OTHER });
  const before = structuredClone(event);
  await f.context(event);
  expect(event).toStrictEqual(before);
  expect(f.lastFailure(SID)).toMatchObject({ stage: "context", code: "CONTEXT_SHAPING_FAILED" });
  expect(f.store.records(SID).at(-1)).toMatchObject({ kind: "activation", anchor });
  const attempts = run.mock.calls.length;
  expect(attempts).toBeGreaterThan(0);
  await f.context(event);
  expect(event).toStrictEqual(before);
  expect(run.mock.calls.length).toBeGreaterThan(attempts);
});

test("B44: a rejected model call backs off and projects committed memory with a sanitized diagnostic", async () => {
  const run = vi.fn(async (): Promise<ObservationText> => {
    throw new Error("model rejected: excerpt from the private transcript");
  });
  const f = fixture({ observer: { available: () => true, run } });
  const ask = f.user(bulk(5_000));
  const history = f.assistant(bulk(1_000));
  f.user("next");
  await f.buffer("history", [ask, history], 6_000);
  expect(hasOM((await f.send({ model: OTHER })).messages)).toBe(true);
  f.assistant(bulk(60_001));
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const reported = await f.send().finally(() => {
    const lines = stderr.mock.calls.map(([line]) => line);
    stderr.mockRestore();
    expect(lines).toEqual(["[opencode-om] block: OBSERVER_CALL_FAILED\n"]);
  });
  expect(hasOM(reported.messages)).toBe(true);
  expect(reported.messages.some(({ id }) => id === history)).toBe(false);
  expect(f.lastFailure(SID)).toMatchObject({ stage: "block", code: "OBSERVER_CALL_FAILED" });
  const attempts = run.mock.calls.length;
  expect(attempts).toBeGreaterThan(0);
  expect(bytes((await f.send()).messages)).toEqual(bytes(reported.messages));
  expect(run).toHaveBeenCalledTimes(attempts);
  f.advance(MINUTE);
  await f.send();
  expect(run.mock.calls.length).toBeGreaterThan(attempts);
});

test("B60/B44/B46: a stage success clears its failure and a clean success clears failover", async () => {
  const attempt: Attempt = {
    model: "fixture/broken",
    kind: "transient",
    tag: "Generate.ProviderRequestError",
    reason: "provider",
    status: 500,
    message: "Provider echoed private content",
  };
  const success = { observations: "- Work recorded", observationTokens: 10, model: "fixture/next" };
  const run = vi
    .fn()
    .mockRejectedValueOnce(new ChainError([attempt]))
    .mockRejectedValueOnce(new ChainError([attempt]))
    .mockResolvedValueOnce({ ...success, attempts: [attempt] })
    .mockResolvedValueOnce({ ...success, attempts: [] });
  const trace = vi.fn();
  const f = fixture({
    observer: { available: () => true, run },
    models: () => ({
      chain: [attempt.model, success.model],
      available: [attempt.model, success.model],
      reason: undefined,
    }),
    trace,
  });
  const send = async () => {
    await f.send();
    await flushWork();
  };
  f.user();
  f.assistant(bulk(7_000));
  await send();
  expect(await f.status(SID)).toMatchObject({
    lastFailure: {
      stage: "buffer",
      attempts: [{ model: attempt.model, tag: attempt.tag, status: 500 }],
    },
    backoff: { buffer: { ms: MINUTE, until: f.now + MINUTE } },
  });
  expect((await f.status(SID)).lastFallback).toBeUndefined();
  f.advance(MINUTE - 1);
  await send();
  expect(run).toHaveBeenCalledTimes(1);
  f.advance(1);
  await send();
  expect((await f.status(SID)).backoff).toEqual({
    buffer: { ms: 2 * MINUTE, until: f.now + 2 * MINUTE },
  });
  f.advance(2 * MINUTE);
  await send();
  expect(await f.status(SID)).toMatchObject({
    backoff: {},
    lastFallback: { kind: "buffer", servedBy: success.model, attempts: [{ model: attempt.model }] },
  });
  expect((await f.status(SID)).lastFailure).toBeUndefined();
  expect((await f.status(SID)).backoff).toEqual({});
  expect(f.store.records(SID)).toMatchObject([{ kind: "chunk", model: success.model }]);
  expect(f.store.records(SID)[0]).not.toHaveProperty("attempts");
  expect(trace.mock.calls.map(([entry]) => entry)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ event: "chain", available: [attempt.model, success.model] }),
      expect.objectContaining({ event: "model-error", kind: "buffer" }),
      expect.objectContaining({ event: "failover", kind: "buffer", servedBy: success.model }),
    ]),
  );
  expect(JSON.stringify([await f.status(SID), trace.mock.calls])).not.toContain(attempt.message);
  f.assistant(bulk(7_000));
  await send();
  expect(run).toHaveBeenCalledTimes(4);
  expect((await f.status(SID)).lastFallback).toBeUndefined();
});

function blockingSiblings() {
  const first = Promise.withResolvers<Observed>();
  const second = Promise.withResolvers<Observed>();
  const run = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const trace = vi.fn();
  const f = fixture({ observer: { available: () => true, run }, trace });
  f.assistant(bulk(30_100));
  f.assistant(bulk(30_100));
  return { f, first, second, run, trace };
}

const FALLBACK_ATTEMPT: Attempt = {
  kind: "permanent",
  model: "fixture/broken",
  tag: "Generate.UnsupportedModelError",
  message: "Unsupported model",
};

const FALLBACK_OBSERVATION: Observed = {
  observations: "- Successful batch",
  observationTokens: 10,
  model: "fixture/fallback",
  attempts: [FALLBACK_ATTEMPT],
};

test("B46: parallel block successes update failover in completion order", async () => {
  const { f, first, second, run } = blockingSiblings();
  const turn = f.send();
  await flushWork();
  expect(run).toHaveBeenCalledTimes(2);
  second.resolve({ ...FALLBACK_OBSERVATION, model: "fixture/primary", attempts: [] });
  await flushWork();
  first.resolve(FALLBACK_OBSERVATION);
  await turn;
  expect((await f.status(SID)).lastFallback).toMatchObject({
    kind: "block",
    servedBy: FALLBACK_OBSERVATION.model,
  });
  expect(f.store.records(SID).map(({ kind }) => kind)).toEqual(["chunk", "chunk", "activation"]);
});

test("B46: a failed block sibling does not erase a successful batch's failover", async () => {
  const { f, first, second, run, trace } = blockingSiblings();
  const turn = f.send();
  await flushWork();
  expect(run).toHaveBeenCalledTimes(2);
  second.resolve(FALLBACK_OBSERVATION);
  await flushWork();
  first.reject(new ChainError([FALLBACK_ATTEMPT]));
  expect(hasOM((await turn).messages)).toBe(false);
  const { lastFallback, lastFailure, backoff } = await f.status(SID);
  expect(lastFailure?.stage).toBe("block");
  expect(lastFailure?.attempts.map(({ tag }) => tag)).toEqual([FALLBACK_ATTEMPT.tag]);
  expect(backoff.block).toEqual({ ms: MINUTE, until: f.now + MINUTE });
  expect(lastFallback).toMatchObject({ kind: "block", servedBy: FALLBACK_OBSERVATION.model });
  expect(trace).toHaveBeenCalledWith(expect.objectContaining({ event: "failover", kind: "block" }));
  expect(f.store.records(SID)).toEqual([]);
});

test("B45: unavailable models stop new calls but keep committed memory in the request", async () => {
  const run = vi.fn();
  const f = fixture({
    observer: { available: () => false, run },
    models: () => ({
      chain: ["fixture/offline"],
      available: [],
      reason: "No OM candidate is available",
    }),
  });
  const old = f.assistant(bulk(7_000));
  f.user("continue");
  await f.buffer("old", [old], 7_000, 100, {});
  const first = await f.send({ model: OTHER });
  expect(hasOM(first.messages)).toBe(true);
  f.assistant(bulk(7_000));
  expect(hasOM((await f.send({ model: OTHER })).messages)).toBe(true);
  await flushWork();
  expect(run).not.toHaveBeenCalled();
  expect((await f.status(SID)).models).toMatchObject({ available: [], reason: expect.any(String) });
  expect((await f.status(SID)).paused?.kind).toBe("no-model");
});

test.each(["provider_change", "ttl", "threshold"] as const)(
  "B35: run start publishes once on %s and a retry does not move the prefix",
  async (trigger) => {
    const f = fixture();
    const request = f.user();
    const first = f.assistant(bulk(trigger === "threshold" ? 30_001 : 6_000));
    const last = f.assistant(bulk(500));
    const prior = f.now;
    if (trigger !== "threshold") f.advance(10 * MINUTE);
    f.rows.set(last, {
      kind: "assistant",
      provider: MODEL.providerID,
      createdAt: prior,
      completedAt: f.now,
      failed: false,
    });
    const anchor = f.user();
    await f.buffer("first", [request, first], trigger === "threshold" ? 30_002 : 6_001);
    await f.buffer("last", [last], 500);
    const model = trigger === "provider_change" ? OTHER : MODEL;
    const one = await f.send({ model });
    expect(hasOM(one.messages)).toBe(true);
    expect(f.store.records(SID).at(-1)).toMatchObject({
      kind: "activation",
      trigger,
      anchor,
      chunkIds: ["first"],
    });
    expect(bytes((await f.send({ model })).messages)).toEqual(bytes(one.messages));
    expect(f.store.records(SID).filter(({ kind }) => kind === "activation")).toHaveLength(1);
  },
);

test.each([
  { name: "a different provider", model: OTHER, activates: true },
  { name: "a different model on the same provider", model: OTHER_MODEL, activates: false },
])(
  "run start keeps chunks across $name when provider metadata changes",
  async ({ model, activates }) => {
    const f = fixture({
      observer: {
        available: () => true,
        run: async () => ({
          observations: "- Buffered on the original model",
          observationTokens: 50,
        }),
      },
    });
    try {
      const covered: string[] = [];
      const messages: RequestMessage[] = [];
      for (let i = 0; i < 2; i++) {
        const content = text(bulk(7_000));
        const id = f.assistant(content.text);
        covered.push(id);
        messages.push({
          id,
          role: "assistant",
          content: [
            { ...content, providerMetadata: { [MODEL.providerID]: { itemId: `msg_${i}` } } },
          ],
        });
        expect(hasOM((await f.send({ messages: messages.slice() })).messages)).toBe(false);
        await flushWork();
      }
      const { buffered } = (await f.store.read(SID)).engine;
      expect(buffered.map(({ unitIds }) => unitIds)).toEqual(covered.map((id) => [id]));

      f.assistant(bulk(2_000));
      const anchor = f.user("start a new run");
      const shaped = await f.send({ model });
      expect(f.store.records(SID).filter(({ kind }) => kind === "discard")).toEqual([]);
      if (activates) {
        expect(f.store.records(SID).at(-1)).toMatchObject({
          kind: "activation",
          trigger: "provider_change",
          anchor,
          chunkIds: buffered.map(({ id }) => id),
        });
        expect(hasOM(shaped.messages)).toBe(true);
        expect(shaped.messages.slice(1)).toEqual(f.raw.slice(covered.length));
      } else {
        expect((await f.store.read(SID)).engine.buffered).toEqual(buffered);
        expect(shaped.messages).toEqual(f.raw);
      }
    } finally {
      f.dispose();
    }
  },
);

test("a ready chunk ignores run-start triggers on a same-anchor retry and a later step", async () => {
  const f = fixture();
  f.user();
  const history = f.assistant(bulk(7_000));
  const first = f.user("start the run");
  await f.send({ model: OTHER });
  await f.buffer("ready", [history], 7_000);
  const records = f.store.records(SID);

  const retry = await f.send({ model: OTHER });
  expect(hasOM(retry.messages), "a same-anchor retry is not a run start").toBe(false);
  expect(f.store.records(SID)).toEqual(records);

  f.assistant("one more step", MODEL.providerID);
  f.advance(10 * MINUTE);
  const later = await f.send({ model: OTHER });
  expect(hasOM(later.messages), "a later step is not a run start").toBe(false);
  expect(later.messages.some(({ id }) => id === first)).toBe(true);
  expect(f.store.records(SID)).toEqual(records);

  const next = f.user("start a new run");
  expect(hasOM((await f.send({ model: OTHER })).messages)).toBe(true);
  expect(f.store.records(SID).at(-1)).toMatchObject({
    kind: "activation",
    trigger: "provider_change",
    anchor: next,
    chunkIds: ["ready"],
  });
});

test("B32: an activation does not reach the request until the store commit returns", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = fixture({
    store: (store) => ({
      ...store,
      async commit(input, onReload) {
        if (input.change.kind === "activate") {
          entered.resolve();
          await release.promise;
        }
        return store.commit(input, onReload);
      },
    }),
  });
  const ask = f.user(bulk(6_000));
  const reply = f.assistant();
  f.user("next");
  await f.buffer("history", [ask, reply], 6_001);
  const event = requestEvent(f.raw, { model: OTHER });
  const before = structuredClone(event);
  const work = f.context(event);
  await entered.promise;
  expect(event).toStrictEqual(before);
  expect(f.store.records(SID).at(-1)?.kind).toBe("chunk");
  release.resolve();
  await work;
  expect(hasOM(event.messages)).toBe(true);
});

test("B35: only the person's request and newest goal stay raw until the next publication", async () => {
  const f = fixture();
  const ask = f.user(bulk(6_000));
  const oldGoal = f.user("old goal", "injected", true);
  const goal = f.user("goal", "injected", true);
  const inbox = f.user("inbox", "injected");
  const reply = f.assistant();
  const wake = f.user("wake", "injected");
  await f.buffer("history", [ask, oldGoal, goal, inbox], 6_100);
  const first = await f.send({ model: OTHER });
  const ids = (event: SessionContext) => event.messages.flatMap(({ id }) => id ?? []);
  expect(ids(first)).toEqual([ask, goal, reply, wake]);
  const nextAsk = f.user("next ask");
  const nextGoal = f.user("next goal", "injected", true);
  const between = await f.send();
  expect(ids(between)).toEqual([...ids(first), nextAsk, nextGoal]);
  const large = f.assistant(bulk(5_500));
  const anchor = f.user("new wake", "injected");
  await f.buffer("more", [reply, nextAsk, nextGoal], 100);
  const last = await f.send({ model: OTHER });
  expect(ids(last)).toEqual([wake, nextAsk, nextGoal, large, anchor]);
  const published = bytes(last.messages);
  f.tool("one more step");
  const extended = bytes((await f.send({ model: OTHER })).messages);
  expect(extended.slice(0, published.length)).toEqual(published);
  expect(extended.length).toBeGreaterThan(published.length);
});

test("JSON replay of the private journal preserves the human and goal omissions", async () => {
  const f = fixture();
  const ask = f.user(bulk(6_000));
  const goal = f.user("goal", "injected", true);
  const old = f.assistant();
  f.user("wake", "injected");
  await f.buffer("history", [ask, goal, old], 6_100);
  await f.send({ model: OTHER });
  const snapshot = await f.store.read(SID);
  const replayed = replay(JSON.parse(JSON.stringify(f.store.records(SID))));
  expect(omittedUnitIds(snapshot.engine)).toEqual(new Set([old]));
  expect(omittedUnitIds(replayed.engine)).toEqual(new Set([old]));
  expect(replayed.engine.exemptUnitIds).toEqual(new Set([ask, goal]));
});

test("B19: an activation of task-less buffered chunks keeps the earlier block chunk's task", async () => {
  const f = fixture();
  const first = f.assistant();
  const second = f.assistant();
  const activate = (chunk: string, trigger: "block" | "threshold") =>
    f.store.commit({
      sessionId: SID,
      anchor: second,
      at: f.now,
      change: { kind: "activate", chunkIds: [chunk], trigger, visibleUnits: [] },
    });
  const hint = { task: "Current objective", suggestion: "Continue the current work" };
  await f.buffer("block", [first], 7_000, 100, hint);
  await activate("block", "block");
  await f.buffer("buffered", [second], 7_000, 100, {});
  const live = await activate("buffered", "threshold");
  expect(live.section).toMatchObject(hint);
  expect(replay(JSON.parse(JSON.stringify(f.store.records(SID)))).section).toMatchObject(hint);
});

test("B19: the observer's prior-task hint uses a reflection-supplied task", async () => {
  const run = vi.fn(async (_: ObserveInput) => ({
    observations: "- Finished the latest block.",
    observationTokens: 10,
    title: "New observer title",
  }));
  const f = fixture({ observer: { available: () => true, run } });
  const first = f.assistant();
  const next = f.user("continue");
  await f.buffer("old", [first], 10, 100, { task: "Start from A" });
  await f.store.commit({
    sessionId: SID,
    anchor: next,
    at: f.now,
    change: { kind: "activate", chunkIds: ["old"], trigger: "block", visibleUnits: [] },
  });
  await f.store.commit({
    sessionId: SID,
    anchor: next,
    at: f.now,
    change: {
      kind: "reflect",
      visibleUnits: [],
      candidate: {
        id: "reflection",
        basis: { chunkIds: ["old"] },
        observations: "- Reflected A into B.",
        observationTokens: 10,
        task: "Continue from B",
        suggestion: "Check B's result.",
      },
    },
  });
  f.assistant(bulk(61_000));
  await f.send();
  expect(run).toHaveBeenCalled();
  expect(run.mock.calls.every(([input]) => input.mode === "block")).toBe(true);
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({
      mode: "block",
      active: "- Reflected A into B.",
      buffered: [],
      priorTask: "Continue from B",
      priorSuggestion: "Check B's result.",
      priorTitle: "Fixture session title",
    }),
  );
  expect(f.store.records(SID)).toContainEqual(
    expect.objectContaining({
      kind: "chunk",
      model: "fixture/observer",
      title: "New observer title",
    }),
  );
});

test("B19: the block observer uses a discarded chunk's task over the published task", async () => {
  const run = vi.fn(async (_: ObserveInput) => ({
    observations: "- Observed the rest.",
    observationTokens: 10,
  }));
  const f = fixture({ observer: { available: () => true, run } });
  const first = f.assistant();
  const latest = f.assistant(bulk(61_000));
  await f.buffer("published", [first], 10, 100, { task: "Task A" });
  await f.store.commit({
    sessionId: SID,
    anchor: latest,
    at: f.now,
    change: { kind: "activate", chunkIds: ["published"], trigger: "block", visibleUnits: [] },
  });
  await f.buffer("discarded", [latest], 61_000, 100, { task: "Task B" });
  const snapshot = await f.store.commit({
    sessionId: SID,
    at: f.now,
    change: { kind: "discard", chunkIds: ["discarded"] },
  });
  expect(snapshot.section?.task).toBe("Task A");
  expect(snapshot.hint.task).toBe("Task B");
  await f.send();
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ mode: "block", priorTask: "Task B" }));
});

test.each([
  {
    name: "without a task keeps A",
    fields: {},
    recorded: { task: undefined, suggestion: undefined },
    expected: { task: "Current objective", suggestion: "Continue the current work" },
  },
  {
    name: "with empty task fields keeps A",
    fields: { task: "", suggestion: "" },
    recorded: { task: undefined, suggestion: undefined },
    expected: { task: "Current objective", suggestion: "Continue the current work" },
  },
  {
    name: "supplies the latest task hint",
    fields: { task: "Next objective", suggestion: "Start the next work" },
    recorded: { task: "Next objective", suggestion: "Start the next work" },
    expected: { task: "Next objective", suggestion: "Start the next work" },
  },
])(
  "B19: a reflection $name on publication and JSON replay",
  async ({ fields, recorded, expected }) => {
    const f = fixture();
    const earlier = f.assistant();
    const anchor = f.assistant();
    await f.buffer("earlier", [earlier], 7_000, 100, {
      task: "Current objective",
      suggestion: "Continue the current work",
    });
    await f.buffer("later", [anchor], 7_000, 100, {});
    await f.store.commit({
      sessionId: SID,
      anchor,
      at: f.now,
      change: {
        kind: "activate",
        chunkIds: ["earlier", "later"],
        trigger: "threshold",
        visibleUnits: [],
      },
    });
    const live = await f.store.commit({
      sessionId: SID,
      anchor,
      at: f.now,
      change: {
        kind: "reflect",
        visibleUnits: [],
        candidate: {
          id: "reflected",
          basis: { chunkIds: ["earlier"] },
          observations: "Consolidated history",
          observationTokens: 50,
          ...fields,
        },
      },
    });
    const records = f.store.records(SID);
    const reflection = records.at(-1);
    expect(reflection).toMatchObject({ kind: "reflection" });
    for (const field of ["task", "suggestion"] as const) {
      if (recorded[field] === undefined) expect(reflection).not.toHaveProperty(field);
      else expect(reflection).toHaveProperty(field, recorded[field]);
    }
    const replayed = replay(JSON.parse(JSON.stringify(records)));
    expect.soft(live.section, "live section").toMatchObject(expected);
    expect.soft(replayed.section, "replayed section").toMatchObject(expected);
    expect.soft(live, "live hint").toMatchObject({ hint: expected });
    expect.soft(replayed, "replayed hint").toMatchObject({ hint: expected });
  },
);

test("the package does not export a phase-2 journal API", () => {
  const { resolve } = createRequire(import.meta.url);
  expect(() => resolve("@solvedbydev/opencode-observational-memory/store")).toThrow(
    expect.objectContaining({ code: "ERR_PACKAGE_PATH_NOT_EXPORTED" }),
  );
});

test.each([
  { mode: "buffer", secondTokens: 19_000, targetTokens: 15_750 },
  { mode: "sync", secondTokens: 24_000, targetTokens: 40_000 },
])(
  "B26: $mode reflection selects the intended chunk slice and target",
  async ({ mode, secondTokens, targetTokens }) => {
    const run = vi.fn(async (_: ReflectInput) => ({
      observations: "- Reflected work.",
      observationTokens: 10,
    }));
    const f = fixture({ reflector: { available: () => true, run } });
    const first = f.assistant();
    const second = f.assistant();
    const anchor = f.user();
    await f.buffer("first", [first], 11, 21_000, { task: "Continue the review" });
    await f.buffer("second", [second], 11, secondTokens, {});
    await f.store.commit({
      sessionId: SID,
      anchor,
      at: f.now,
      change: {
        kind: "activate",
        chunkIds: ["first", "second"],
        trigger: "block",
        visibleUnits: [],
      },
    });
    await f.send();
    await flushWork();
    expect(run).toHaveBeenCalledTimes(1);
    const input = run.mock.calls[0]?.[0];
    expect(input).toMatchObject({ mode, targetTokens });
    expect(input?.observations).toContain(`range="${first}:${first}"`);
    if (mode === "sync") {
      expect(input?.observations).toContain(`range="${second}:${second}"`);
      expect(input?.priorTask).toBe("Continue the review");
    } else {
      expect(input?.observations).not.toContain(`range="${second}:${second}"`);
      expect(input?.priorTask).toBeUndefined();
    }
  },
);

test("B25: a buffered reflection changes no request bytes and writes no record until publication", async () => {
  const pending = Promise.withResolvers<ObservationText>();
  const reflect = vi.fn(() => pending.promise);
  const f = fixture({ reflector: { available: () => true, run: reflect } });
  const ask = f.user(bulk(6_000));
  const old = f.assistant();
  const newer = f.user("continue");
  await f.buffer("first", [ask, old], 6_100, 20_100);
  const first = await f.send({ model: OTHER });
  await flushWork();
  expect(reflect).toHaveBeenCalledTimes(1);
  const records = f.store.records(SID);
  pending.resolve({ observations: "Consolidated history", observationTokens: 5_000 });
  await flushWork();
  expect(f.store.records(SID)).toEqual(records);
  expect(bytes((await f.send({ model: OTHER })).messages)).toEqual(bytes(first.messages));
  expect(f.store.records(SID)).toEqual(records);

  const middle = f.assistant(bulk(6_000));
  const newest = f.user();
  await f.buffer("second", [newer, middle], 6_100, 20_100);
  const projected = await f.send({ model: OTHER });
  expect(f.store.records(SID).at(-1)).toMatchObject({
    kind: "reflection",
    foldedChunkIds: ["first"],
    exempt: [newest],
    model: "fixture/reflector",
    level: 1,
  });
  expect(bytes(projected.messages)[0]).toContain("Consolidated history");
});

test("B58: a restart drops the buffered reflection and backoff", async () => {
  const storage = memoryStorage();
  const pending = Promise.withResolvers<ObservationText>();
  const reflect = vi.fn(() => pending.promise);
  const f = fixture({ storage, reflector: { available: () => true, run: reflect } });
  const ask = f.user(bulk(6_000));
  const old = f.assistant();
  const newer = f.user("continue");
  await f.buffer("first", [ask, old], 6_100, 20_100);
  await f.send({ model: OTHER });
  await flushWork();
  expect(reflect).toHaveBeenCalledTimes(1);
  pending.resolve({ observations: "Not persisted", observationTokens: 5_000 });
  await flushWork();
  const middle = f.assistant(bulk(6_000));
  f.user();
  await f.buffer("second", [newer, middle], 6_100, 20_100);
  f.dispose();
  const restarted = fixture({ storage, host: { rows: async () => f.rows } });
  const restartedRequest = await restarted.send({ model: OTHER, messages: f.raw });
  expect(hasOM(restartedRequest.messages)).toBe(true);
  expect(bytes(restartedRequest.messages)[0]).not.toContain("Not persisted");
  expect(restarted.store.records(SID).map(({ kind }) => kind)).not.toContain("reflection");

  const failureStorage = memoryStorage();
  const failure = fixture({
    storage: failureStorage,
    host: { rows: async () => f.rows },
    reflector: {
      available: () => true,
      run: async () => {
        throw new Error("Fixture reflector failure");
      },
    },
  });
  await failure.buffer("first", [ask, old], 6_100, 20_100);
  await failure.send({ model: OTHER, messages: f.raw.slice(0, 3) });
  await flushWork();
  expect(Object.keys((await failure.status(SID)).backoff)).toContain("reflect");
  failure.dispose();
  const afterFailure = fixture({ storage: failureStorage, host: { rows: async () => f.rows } });
  await afterFailure.send({ model: OTHER, messages: f.raw.slice(0, 3) });
  expect((await afterFailure.status(SID)).backoff).toEqual({});
});

test("B60/B57: a status read after a move does not consume the next hook's store-reload signal", async () => {
  const storage = memoryStorage();
  const old = Promise.withResolvers<ObservationText>();
  const started = Promise.withResolvers<AbortSignal>();
  let available = true;
  const f = fixture({
    storage,
    observer: {
      available: () => available,
      run({ signal }) {
        started.resolve(signal);
        return old.promise;
      },
    },
  });
  f.assistant(bulk(9_000));
  const anchor = f.user("continue");
  expect(hasOM((await f.send()).messages)).toBe(false);
  const signal = await started.promise;
  available = false;

  const other = createStore(storage);
  await other.commit({
    sessionId: SID,
    at: f.now,
    anchor,
    seen: [[anchor, "user", f.now]],
    change: {
      kind: "buffer",
      chunk: {
        id: "external",
        unitIds: [],
        range: `${anchor}:${anchor}`,
        observations: "- Stored at the other location.",
        observationTokens: 10,
        messageTokens: 1,
      },
    },
  });
  await other.commit({
    sessionId: SID,
    at: f.now,
    anchor,
    change: { kind: "activate", chunkIds: ["external"], trigger: "threshold", visibleUnits: [] },
  });

  f.placementChanged(SID);
  expect((await f.status(SID)).memoryTokens).toBe(10);
  expect(JSON.stringify((await f.send()).messages)).toContain("Stored at the other location");
  expect(signal.aborted).toBe(true);
  old.resolve({ observations: "Retired after moving", observationTokens: 10 });
  await flushWork();
  expect((await createStore(storage).read(SID)).engine.buffered).toEqual([]);
  await f.dispose();
});

test("B28: a held buffered reflection survives compaction and activates at ≥40k", async () => {
  const reflect = vi.fn(async (_: ReflectInput) => ({
    observations: "Consolidated before compaction",
    observationTokens: 5_000,
  }));
  const f = fixture({ reflector: { available: () => true, run: reflect } });
  const ask = f.user(bulk(6_000));
  const old = f.assistant();
  const newer = f.user("Continue");
  await f.buffer("first", [ask, old], 6_100, 21_000);
  await f.send({ model: OTHER });
  await flushWork();
  expect(reflect.mock.calls.map(([input]) => input.mode)).toEqual(["buffer"]);

  const middle = f.assistant(bulk(5_000));
  const keep = f.user("Retain this request");
  await f.buffer("second", [newer, middle], 5_100, 19_000);
  f.advance(10);
  const result = await f.compact("checkpoint", { messages: f.raw.slice(2) });
  expect(result?.metadata?.keepID).toBe(keep);
  expect(result?.metadata?.omPreparation).toEqual(expect.any(String));
  await f.send();
  await flushWork();
  expect.soft(reflect).toHaveBeenCalledTimes(1);

  f.finishCompaction("checkpoint", result?.metadata);
  f.user("After compaction");
  const projected = await f.send();
  expect(f.store.records(SID)).toContainEqual(
    expect.objectContaining({ kind: "activation", trigger: "compaction", chunkIds: ["second"] }),
  );
  expect(f.store.records(SID).at(-1)).toMatchObject({
    kind: "reflection",
    foldedChunkIds: ["first"],
  });
  expect(bytes(projected.messages)[0]).toContain("Consolidated before compaction");
  await flushWork();
  expect(reflect).toHaveBeenCalledTimes(1);
});

test("B28: an in-flight buffered reflection survives a transcript shrink and is published when live", async () => {
  const pending = Promise.withResolvers<ObservationText>();
  const reflect = vi
    .fn(async (_: ReflectInput & { signal: AbortSignal }) => ({
      observations: "Replacement reflection",
      observationTokens: 5_000,
    }))
    .mockImplementationOnce(() => pending.promise);
  const f = fixture({ reflector: { available: () => true, run: reflect } });
  try {
    const ask = f.user(bulk(6_000));
    const hidden = f.assistant();
    const newer = f.user("continue");
    await f.buffer("first", [ask, hidden], 6_100, 20_100);
    const first = await f.send({ model: OTHER });
    await flushWork();
    expect(reflect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: "buffer" }));

    f.raw.splice(1, 1);
    expect(bytes((await f.send({ model: OTHER })).messages)).toEqual(bytes(first.messages));
    expect.soft(reflect.mock.calls[0]?.[0].signal.aborted).toBe(false);
    pending.resolve({ observations: "Consolidated in flight", observationTokens: 5_000 });
    await flushWork();

    const middle = f.assistant(bulk(6_000));
    f.user("next");
    await f.buffer("second", [newer, middle], 6_100, 20_100);
    const projected = await f.send({ model: OTHER });
    expect(f.store.records(SID).at(-1)).toMatchObject({
      kind: "reflection",
      foldedChunkIds: ["first"],
    });
    expect(bytes(projected.messages)[0]).toContain("Consolidated in flight");
    expect(reflect).toHaveBeenCalledTimes(1);
  } finally {
    await f.dispose();
  }
});

test("a projection failure does not repeat the completed run-start pass on retry", async () => {
  let rejectProjection = false;
  const f = fixture({
    clock: (): number =>
      rejectProjection && f.store.records(SID).at(-1)?.kind === "activation" ? NaN : f.now,
  });
  const ask = f.user(bulk(4_000));
  const reply = f.assistant();
  const later = f.assistant(bulk(5_000));
  f.user("next");
  await f.buffer("first", [ask, reply], 4_000);
  await f.buffer("second", [later], 5_000);
  rejectProjection = true;
  const event = await f.send({ model: OTHER });
  expect(event).toStrictEqual(requestEvent(f.raw, { model: OTHER }));
  expect(f.lastFailure(SID)).toMatchObject({ stage: "context" });
  const records = f.store.records(SID);
  expect(records.at(-1)).toMatchObject({ kind: "activation", chunkIds: ["first"] });
  rejectProjection = false;
  expect(hasOM((await f.send({ model: OTHER })).messages)).toBe(true);
  expect(f.store.records(SID)).toEqual(records);
});
