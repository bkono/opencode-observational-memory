import type { SessionGenerate } from "@opencode/plugin/promise/session";
import { expect, test, vi } from "vitest";
import { memoryStorage } from "../store.ts";
import {
  bulk,
  CHILD,
  fixture,
  flushWork,
  MINUTE,
  MODEL,
  requestEvent,
  SID,
  text,
} from "./context-fixtures.ts";

function generateRequest(f: ReturnType<typeof fixture>, overrides: Partial<SessionGenerate> = {}) {
  return requestEvent([...f.raw, { role: "user", content: [text("Goal judge")] }], overrides);
}

test("B39: generate projects the next primary prefix without writing keys or starting model work", async () => {
  const storage = memoryStorage();
  const run = vi.fn(async () => ({
    observations: "Unexpected observation",
    observationTokens: 10,
  }));
  const f = fixture({
    storage,
    observer: { available: () => true, run },
    reflector: { available: () => true, run },
  });
  const old = f.user(bulk(12_000));
  f.assistant();
  await f.buffer("active", [old], 12_000);
  await f.store.commit({
    sessionId: SID,
    at: f.now,
    anchor: old,
    change: { kind: "activate", chunkIds: ["active"], visibleUnits: [], trigger: "threshold" },
  });
  const generates = generateRequest(f);
  const before = await storage.scan({ prefix: `om/v1/${SID}/r/` });
  await f.generate(generates);
  await flushWork();
  expect(await storage.scan({ prefix: `om/v1/${SID}/r/` })).toEqual(before);
  expect(run).not.toHaveBeenCalled();
  expect(JSON.stringify(generates.messages)).toContain("Memory active");
  f.user("Next primary");
  const primary = await f.send();
  expect(generates.messages.slice(0, -1)).toEqual(primary.messages.slice(0, -1));
});

test("B39: generate projects an unpublished matching preparation without an activation write", async () => {
  const f = fixture();
  const old = f.user(bulk(5_000));
  f.assistant();
  await f.buffer("prepared", [old], 5_000);
  const prepared = await f.compact();
  f.finishCompaction("checkpoint", prepared?.metadata);
  const request = generateRequest(f);
  const before = f.store.records(SID);
  await f.generate(request);
  expect(JSON.stringify(request.messages)).toContain("Memory prepared");
  expect(f.store.records(SID)).toEqual(before);
  f.user("Next primary");
  expect(request.messages.slice(0, -1)).toEqual((await f.send()).messages.slice(0, -1));
  expect(f.store.records(SID).at(-1)).toMatchObject({ kind: "activation", trigger: "compaction" });
});

test("B39: no-history generate is unchanged without reading rows", async () => {
  const rows = vi.fn(async () => new Map());
  const f = fixture({ host: { rows } });
  const request = generateRequest(f);
  const raw = structuredClone(request);
  await f.generate(request);
  expect(request).toEqual(raw);
  expect(rows).not.toHaveBeenCalled();
});

test("B39/B53: child generate leaves everything unchanged except om_recall", async () => {
  const rows = vi.fn(async () => new Map());
  const f = fixture({ host: { rows } });
  f.user();
  const request = generateRequest(f, { sessionID: CHILD });
  const raw = structuredClone(request);
  request.tools.om_recall = { description: "Recall", input: { type: "object" } };
  await f.generate(request);
  expect(request).toEqual(raw);
  expect(rows).not.toHaveBeenCalled();
});

test.each([false, true])(
  "B37: shaped generate only prevents TTL activation on the same provider and model (same=%s)",
  async (same) => {
    const f = fixture();
    const old = f.user(bulk(5_000));
    f.assistant();
    await f.buffer("idle", [old], 5_000);
    f.advance(9 * MINUTE);
    const model = same ? MODEL : { ...MODEL, id: "other" as typeof MODEL.id };
    await f.generate(generateRequest(f, { model }));
    f.advance(2 * MINUTE);
    f.user("Next run");
    await f.send();
    const activations = f.store.records(SID).filter((record) => record.kind === "activation");
    expect(activations.map(({ trigger }) => trigger)).toEqual(same ? [] : ["ttl"]);
  },
);

test("B39/B51: generate leaves a rewound request raw and leaves the rewind for primary", async () => {
  const f = fixture();
  const kept = f.user("Keep");
  const deleted = f.assistant("Delete");
  await f.buffer("past", [kept], 3_000);
  f.raw.pop();
  f.rows.delete(deleted);
  const request = generateRequest(f);
  const before = structuredClone(request);
  await f.generate(request);
  expect(request).toEqual(before);
  expect(f.store.records(SID).map(({ kind }) => kind)).toEqual(["chunk"]);
  await f.send();
  expect(f.store.records(SID).map(({ kind }) => kind)).toEqual(["chunk", "rewind"]);
});

test("B39/B52: generate leaves a fork without a seed raw and writes nothing", async () => {
  const f = fixture({
    host: {
      forkOf: async () => ({ source: CHILD, boundary: { type: "through", messageID: "old" } }),
    },
  });
  f.user();
  const request = generateRequest(f);
  const before = structuredClone(request);
  await f.generate(request);
  expect(request).toEqual(before);
  expect(f.store.records(SID)).toEqual([]);
});
