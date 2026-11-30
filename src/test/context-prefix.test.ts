import { expect, test } from "vitest";
import type { ObservationText } from "../store.ts";
import { bytes, fixture, flushWork, MINUTE, SID, text } from "./context-fixtures.ts";

function extendsPrefix(previous: readonly string[], next: readonly string[]): boolean {
  return next.length >= previous.length && previous.every((item, i) => next[i] === item);
}

function rng(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x1_0000_0000;
  };
}

test("append-only requests move exactly on publication or a day rollover with memory", async () => {
  const witnessed = new Set<string>();
  for (let seed = 1; seed <= 12; seed++) {
    const random = rng(seed);
    const pending: Array<() => void> = [];
    let observations = 0;
    let reflections = 0;
    let canUseModels = true;
    let stalled = false;
    const f = fixture({
      observer: {
        available: () => canUseModels,
        run: ({ mode }) => {
          const seq = ++observations;
          const result: ObservationText = {
            observationTokens: 20_100,
            observations: `Date: November 30, 2026\n- Observer result ${seq}`,
            task: `task ${seq}`,
            suggestion: `suggestion ${seq}`,
          };
          if (mode === "block") return Promise.resolve(result);
          const wait = Promise.withResolvers<ObservationText>();
          pending.push(() => wait.resolve(result));
          return wait.promise;
        },
      },
      reflector: {
        available: () => canUseModels,
        run: async () => ({
          observationTokens: 8_000,
          observations: `Date: November 30, 2026\n- Reflection ${++reflections}`,
        }),
      },
    });

    let previous: { raw: string[]; projected: string[]; records: number; day: string } | undefined;
    async function send() {
      const out = await f.send();
      const raw = bytes(f.raw);
      const projected = bytes(out.messages);
      const records = f.store.records(SID);
      const day = new Date(f.now).toISOString().slice(0, 10);
      expect(out.system).toEqual([text("instructions")]);
      expect(out.tools).toEqual({ run: { description: "run", input: { type: "object" } } });
      expect(f.lastFailure(SID)).toBeUndefined();
      if (previous) {
        expect(extendsPrefix(previous.raw, raw)).toBe(true);
        const appended = records.slice(previous.records);
        const publication = appended.some(({ kind }) => kind !== "chunk");
        const hasMemory = records.some(({ kind }) => kind !== "chunk");
        const rollover = hasMemory && previous.day !== day;
        expect(
          extendsPrefix(previous.projected, projected),
          `seed ${seed}, record ${records.length}, day ${day}`,
        ).toBe(!publication && !rollover);
        for (const { kind } of appended) witnessed.add(kind);
        if (rollover && !publication) witnessed.add("day-only");
        if (!rollover && !publication && appended.length > 0) witnessed.add("buffer-only");
      }
      previous = { raw, projected, records: records.length, day };
    }

    try {
      f.user("Start the fixture");
      await send();
      for (let step = 0; step < 24; step++) {
        f.advance((1 + Math.floor(random() * 4)) * MINUTE);
        const action = random();
        if (action < 0.12) f.user(`request ${step}`);
        else if (action < 0.24) f.user(`injected ${step}`, "injected", step % 2 === 0);
        else {
          f.tool(
            5_000 + Math.floor(random() * 2_500),
            random() < 0.35
              ? { role: "system", content: [text(`instruction ${step}`)] }
              : undefined,
          );
        }
        if (random() < 0.15) f.raw.push({ role: "user", content: [text(`id-less ${step}`)] });
        await send();
        await flushWork();
        if (pending.length > 0) {
          if (stalled || random() < 0.65) {
            pending.shift()?.();
            stalled = false;
            await flushWork();
          } else stalled = true;
        }
      }
      for (const finish of pending) finish();
      await flushWork();
      canUseModels = false;
      await send();
      f.advance(24 * 60 * MINUTE);
      await send();
    } finally {
      f.dispose();
    }
  }
  expect(witnessed).toEqual(
    new Set(["chunk", "buffer-only", "activation", "reflection", "day-only"]),
  );
}, 20_000);

test("midnight without active memory does not move the request", async () => {
  const f = fixture();
  f.user();
  const before = await f.send();
  f.advance(30 * MINUTE);
  expect(bytes((await f.send()).messages)).toEqual(bytes(before.messages));
  expect(f.store.records(SID)).toEqual([]);
});
