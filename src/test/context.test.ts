import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setImmediate } from "node:timers/promises";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { expect, test, vi } from "vitest";
import { BUFFER_WAIT_MS, omittedUnitIds } from "../engine/index.ts";
import type { ObservationText } from "../store.ts";
import { replay } from "../store.ts";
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

test("a changed owned tool result under the same id crosses the buffering threshold", async () => {
  const f = fixture({
    observer: {
      available: () => true,
      run: async () => ({ observations: "updated result", observationTokens: 50 }),
    },
  });
  const id = f.tool(5_500);
  const result = f.raw.at(-1);
  if (result?.role !== "tool" || !result.content[0]) throw new Error("Expected a tool result");
  await f.send();
  await flushWork();
  expect(f.store.records(SID)).toEqual([]);
  f.raw[f.raw.length - 1] = {
    ...result,
    content: [{ ...result.content[0], result: { type: "text", value: bulk(6_001) } }],
  };
  await f.send();
  await flushWork();
  expect(f.store.records(SID)).toMatchObject([{ kind: "chunk", unitIds: [id] }]);
});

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

test("a detached observation can commit while the backstop turn waits for it", async () => {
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

test("an in-flight observation cannot hide a revised owned tool result", async () => {
  const old = Promise.withResolvers<ObservationText>();
  const fresh = Promise.withResolvers<ObservationText>();
  const seen: { transcript: string; signal: AbortSignal }[] = [];
  const f = fixture({
    observer: {
      available: () => true,
      run: (request) => {
        seen.push(request);
        return seen.length === 1 ? old.promise : fresh.promise;
      },
    },
  });
  try {
    f.user();
    const owner = f.tool(`original result${bulk(7_000)}`);
    const result = f.raw.at(-1);
    if (result?.role !== "tool" || !result.content[0]) throw new Error("Expected a tool result");
    await f.send();
    await flushWork();
    expect(seen.map(({ transcript }) => transcript)).toEqual([
      expect.stringContaining("original result"),
    ]);

    const revised: RequestMessage = {
      ...result,
      content: [
        { ...result.content[0], result: { type: "text", value: `revised result${bulk(7_000)}` } },
      ],
    };
    f.raw[f.raw.length - 1] = revised;
    expect((await f.send()).messages).toContainEqual(revised);
    old.resolve({ observations: "old summary", observationTokens: 50 });
    await flushWork();

    f.assistant(bulk(25_000));
    expect((await f.send()).messages).toContainEqual(revised);
    expect(f.store.records(SID)).toEqual([]);
    expect(seen[0]?.signal.aborted).toBe(true);
    expect(seen.map(({ transcript }) => transcript)).toEqual([
      expect.stringContaining("original result"),
      expect.stringContaining("revised result"),
    ]);

    fresh.resolve({ observations: "new summary", observationTokens: 50 });
    await flushWork();
    const records = f.store.records(SID);
    expect(replay(JSON.parse(JSON.stringify(records))).engine.buffered).toEqual(records);
    const observed = await f.send();
    expect(observed.messages).not.toContainEqual(revised);
    expect(omittedUnitIds((await f.store.read(SID)).engine)).toContain(owner);
    expect(JSON.stringify(observed.messages)).toContain("new summary");
  } finally {
    f.dispose();
  }
});

test("revising an activated tool result leaves it omitted and the prefix unchanged", async () => {
  const f = fixture();
  f.user();
  const owner = f.tool(7_000);
  const resultIndex = f.raw.length - 1;
  const result = f.raw[resultIndex];
  if (result?.role !== "tool" || !result.content[0]) throw new Error("Expected a tool result");
  const reply = f.assistant(bulk(500));
  f.user("next");
  await f.buffer("history", [owner], 7_000);
  await f.buffer("later", [reply], 500);
  const first = await f.send({ model: OTHER });
  expect(hasOM(first.messages)).toBe(true);
  expect(first.messages).not.toContainEqual(result);
  const records = f.store.records(SID);
  expect(records.at(-1)).toMatchObject({ kind: "activation", chunkIds: ["history"] });
  f.raw[resultIndex] = {
    ...result,
    content: [{ ...result.content[0], result: { type: "text", value: "shortened result" } }],
  };
  expect(bytes((await f.send({ model: OTHER })).messages)).toEqual(bytes(first.messages));
  expect(f.store.records(SID)).toEqual(records);
  const { engine } = await f.store.read(SID);
  expect(omittedUnitIds(engine)).toContain(owner);
  expect(engine.buffered.map(({ id }) => id)).toEqual(["later"]);
});

test("restoring a superseded revision before activation never publishes overlapping observations", async () => {
  let observations = 0;
  const f = fixture({
    observer: {
      available: () => true,
      run: async () => {
        const n = ++observations;
        return { observations: `summary ${n}`, task: `task ${n}`, observationTokens: 50 };
      },
    },
  });
  try {
    const a = f.assistant(`original ${bulk(7_000)}`);
    const original = f.raw[0];
    if (original?.role !== "assistant") throw new Error("Missing original assistant");
    const revised = { ...original, content: [text(`replacement ${bulk(7_000)}`)] };
    const land = async () => {
      await f.send();
      await flushWork();
    };

    await land();
    f.raw[0] = revised;
    const b = f.assistant(bulk(7_000));
    await land();
    f.raw[0] = original;
    await land();
    f.raw[0] = revised;
    f.assistant(bulk(35_000));
    const tail = f.raw.at(-1);
    if (tail?.role !== "assistant") throw new Error("Missing tail assistant");
    f.raw[f.raw.length - 1] = {
      ...tail,
      content: [...tail.content, { type: "tool-call", name: "read", id: "open", input: {} }],
    };
    await land();

    const projected = await f.send();
    const { engine, section } = await f.store.read(SID);
    expect(section?.chunks.flatMap(({ unitIds }) => unitIds)).toEqual([a, b]);
    expect(engine.observedUnitIds).toEqual(new Set([a, b]));
    expect(section?.chunks.map(({ observations, task }) => [observations, task])).toEqual([
      ["summary 4", "task 4"],
    ]);
    expect(section?.task).toBe("task 4");
    expect(JSON.stringify(projected.messages[0])).toContain("task 4");
    expect(f.store.records(SID).filter(({ kind }) => kind === "activation")).toHaveLength(1);
  } finally {
    f.dispose();
  }
});

test("restoring a superseded revision after activation preserves the replacement summary and task", async () => {
  let observations = 0;
  const f = fixture({
    observer: {
      available: () => observations < 2,
      run: async () => {
        const n = ++observations;
        return { observations: `summary ${n}`, task: `task ${n}`, observationTokens: 50 };
      },
    },
  });
  try {
    const id = f.assistant(`original ${bulk(7_000)}`);
    const original = f.raw[0];
    if (original?.role !== "assistant") throw new Error("Missing original assistant");
    await f.send();
    await flushWork();
    f.raw[0] = { ...original, content: [text(`replacement ${bulk(7_000)}`)] };
    await f.send();
    await flushWork();
    const buffered = f.store.records(SID).filter(({ kind }) => kind === "chunk");
    expect(buffered).toMatchObject([
      { kind: "chunk", unitIds: [id], observations: "summary 1", task: "task 1" },
      { kind: "chunk", unitIds: [id], observations: "summary 2", task: "task 2" },
    ]);
    const replacement = buffered[1];
    if (replacement?.kind !== "chunk") throw new Error("Missing replacement observation");

    f.assistant(bulk(23_000));
    const activated = await f.send();
    expect(hasOM(activated.messages)).toBe(true);
    const memory = bytes(activated.messages.slice(0, 1));
    expect(memory[0]).toContain("summary 2");
    expect(memory[0]).toContain("task 2");

    f.raw[0] = original;
    f.assistant(bulk(8_000));
    const restored = await f.send();
    const { section } = await f.store.read(SID);
    expect(section?.chunks.map(({ observations }) => observations)).toEqual(["summary 2"]);
    expect(section?.task).toBe("task 2");
    expect(bytes(restored.messages.slice(0, 1))).toEqual(memory);
    expect(restored.messages.some((message) => message.id === id)).toBe(false);
    expect(f.store.records(SID).filter(({ kind }) => kind === "activation")).toMatchObject([
      { chunkIds: [replacement.id], task: "task 2" },
    ]);
  } finally {
    f.dispose();
  }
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

test("revision and buffering interleavings keep coverage unique and replayable", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  const witnessed = new Set<string>();
  try {
    for (let seed = 1; seed <= 12; seed++) {
      const random = rng(seed);
      const landings: Array<() => void> = [];
      const originals = new Map<number, RequestMessage>();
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
          if (action < 0.25) {
            f.assistant(bulk(6_100 + Math.floor(random() * 1_000)));
          } else if (action < 0.65) {
            const index = Math.floor(random() * f.raw.length);
            const original = originals.get(index);
            const current = f.raw[index];
            if (original) {
              f.raw[index] = original;
              originals.delete(index);
              witnessed.add("restore");
            } else if (current?.role === "assistant") {
              originals.set(index, current);
              f.raw[index] = { ...current, content: [...current.content, text(`edit ${step}`)] };
              witnessed.add("revise");
            }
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
    new Set(["revise", "restore", "landing", "chunk", "discard", "activation"]),
  );
});

test.each([false, true])(
  "a replacement without task fields never publishes stale task fields (reflection=%s)",
  async (reflected) => {
    const f = fixture();
    const ask = f.user();
    const owner = f.assistant(bulk(7_000));
    const ownerIndex = f.raw.length - 1;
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
    f.raw[ownerIndex] = { id: owner, role: "assistant", content: [text(bulk(7_001))] };
    await f.send({ messages: f.raw.slice(0, -1) });
    await f.buffer("replacement", [owner], 7_001, 100, {});

    const shaped = await f.send({ model: OTHER });
    const memory = JSON.stringify(shaped.messages[0]);
    const records = f.store.records(SID);
    const task = reflected ? "reflected task" : undefined;
    const suggestion = reflected ? "reflected suggestion" : undefined;
    expect(records.at(-1)).toMatchObject({
      kind: "activation",
      chunkIds: ["replacement"],
      task,
      suggestion,
    });
    expect(hasOM(shaped.messages)).toBe(true);
    expect(memory).not.toContain("stale task");
    expect(memory).not.toContain("stale suggestion");
    if (task && suggestion) {
      expect(memory).toContain(task);
      expect(memory).toContain(suggestion);
    }
    const snapshot = await f.store.read(SID);
    expect(snapshot.section?.task).toBe(task);
    expect(snapshot.section?.suggestion).toBe(suggestion);
    expect(replay(JSON.parse(JSON.stringify(records)))).toEqual(snapshot);
  },
);

test("the backstop retires its timed-out buffer before blocking and drops late outcomes", async () => {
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

test("the head layout preserves bytes and tool ownership around id-less messages", async () => {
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

test("with memory, a host rewrite preserves the order and bytes of surviving messages", async () => {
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
  f.rows.set(injected, { kind: "injected", goal: false, createdAt: f.now });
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
      commit: (input) =>
        fail && input.change.kind === "buffer"
          ? Promise.reject(new Error("private store details"))
          : store.commit(input),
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

test("a rejected model call backs off and projects committed memory with a sanitized diagnostic", async () => {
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

test.each(["provider_change", "ttl", "threshold"] as const)(
  "run start publishes once on %s and a retry does not move the prefix",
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

test("an activation does not reach the request until the store commit returns", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = fixture({
    store: (store) => ({
      ...store,
      async commit(input) {
        if (input.change.kind === "activate") {
          entered.resolve();
          await release.promise;
        }
        return store.commit(input);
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

test("only the person's request and newest goal stay raw until the next publication", async () => {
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

test("the package does not export a phase-2 journal API", () => {
  const { resolve } = createRequire(import.meta.url);
  expect(() => resolve("@solvedbydev/opencode-observational-memory/store")).toThrow(
    expect.objectContaining({ code: "ERR_PACKAGE_PATH_NOT_EXPORTED" }),
  );
});

test("a buffered reflection changes no request bytes and writes no record until publication", async () => {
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
  });
  expect(bytes(projected.messages)[0]).toContain("Consolidated history");
});

test("shrinking history after a reflection finishes prevents its publication", async () => {
  const pending = Promise.withResolvers<ObservationText>();
  const reflect = vi.fn(() => pending.promise);
  const f = fixture({ reflector: { available: () => true, run: reflect } });
  const control = fixture({ host: { rows: async () => f.rows }, store: () => f.store });
  try {
    const ask = f.user(bulk(6_000));
    const removed = f.assistant();
    const newer = f.user("continue");
    await f.buffer("first", [ask, removed], 6_100, 20_100);
    const first = await f.send({ model: OTHER });
    await flushWork();
    expect(reflect).toHaveBeenCalledTimes(1);
    pending.resolve({ observations: "Consolidated history", observationTokens: 5_000 });
    await flushWork();

    f.raw.splice(1, 1);
    expect(bytes((await f.send({ model: OTHER })).messages)).toEqual(bytes(first.messages));

    const middle = f.assistant(bulk(6_000));
    f.user("next");
    await f.buffer("second", [newer, middle], 6_100, 20_100);
    const expected = await control.send({ model: OTHER, messages: f.raw.slice() });
    const records = f.store.records(SID);
    expect(records.at(-1)).toMatchObject({ kind: "activation", chunkIds: ["second"] });
    const projected = await f.send({ model: OTHER });
    expect(f.store.records(SID)).toEqual(records);
    expect(bytes(projected.messages)).toEqual(bytes(expected.messages));
  } finally {
    f.dispose();
    control.dispose();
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
