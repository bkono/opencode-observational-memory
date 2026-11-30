import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";

type Storage = Plugin.Context["storage"];
type Page = { ms: number; count: number; first?: string; last?: string; next?: string };
type Trial =
  | { bytes: number; failedAt: "set" | "get" | "verify"; error: string }
  | {
      bytes: number;
      setMs: number;
      getMs: number;
    };

const sizes = [1_024, 20_480, 204_800, 2_097_152];
const cap = 64 * 1024 * 1024;
const count = 1_024;
const scanBytes = 20_480;
const key = (index: number) => `scan:${String(index).padStart(4, "0")}`;
const value = (bytes: number, tag: string) => `${tag}${"x".repeat(bytes - 2 - tag.length)}`;
const summary = (samples: number[]) => {
  const ordered = samples.toSorted((a, b) => a - b);
  const at = (p: number) => ordered[Math.ceil(ordered.length * p) - 1];
  return { samples, min: ordered[0], p50: at(0.5), p95: at(0.95), max: ordered.at(-1) };
};

async function trial(storage: Storage, bytes: number, id: string): Promise<Trial> {
  const expected = value(bytes, id);
  let failedAt: "set" | "get" | "verify" = "set";
  try {
    const start = performance.now();
    await storage.set(`trial:${id}`, expected);
    const setMs = performance.now() - start;
    failedAt = "get";
    const readStart = performance.now();
    const got = await storage.get(`trial:${id}`);
    const getMs = performance.now() - readStart;
    failedAt = "verify";
    if (got !== expected) throw new Error("value did not round-trip");
    return { bytes, setMs, getMs };
  } catch (error) {
    return { bytes, failedAt, error: String(error).slice(0, 500) };
  }
}

async function pages(storage: Storage, limit?: number) {
  const result: Page[] = [];
  let after: string | undefined;
  let index = 0;
  do {
    const start = performance.now();
    const { entries, next } = await storage.scan({ prefix: "scan:", after, limit });
    const ms = performance.now() - start;
    for (const entry of entries) {
      assert.equal(entry.key, key(index++));
      assert.equal(entry.value, value(scanBytes, entry.key));
    }
    if (next !== undefined) assert.equal(next, entries.at(-1)?.key);
    result.push({
      ms,
      count: entries.length,
      first: entries[0]?.key,
      last: entries.at(-1)?.key,
      next,
    });
    after = next;
  } while (after !== undefined);
  assert.equal(index, count);
  return { pages: result, count: index, totalMs: result.reduce((sum, page) => sum + page.ms, 0) };
}

async function bench(storage: Storage) {
  const warmup = [];
  const trials = new Map<number, Trial[]>(sizes.map((bytes) => [bytes, []]));
  for (let round = -2; round < 32; round++) {
    for (const bytes of round % 2 === 0 ? sizes : sizes.toReversed()) {
      const id = `${round}:${bytes}`;
      const result = await trial(storage, bytes, id);
      if (round < 0) warmup.push(result);
      else trials.get(bytes)?.push(result);
      await storage.remove(`trial:${id}`);
    }
  }
  const latency = [...trials].map(([bytes, records]) => ({
    bytes,
    setMs: summary(records.flatMap((record) => ("setMs" in record ? [record.setMs] : []))),
    getMs: summary(records.flatMap((record) => ("getMs" in record ? [record.getMs] : []))),
    failures: records.filter((record) => "failedAt" in record),
  }));

  await storage.set("scan-before", true);
  await storage.set("scan;after", true);
  for (let i = count - 1; i >= 0; i--) {
    const name = key(i);
    await storage.set(name, value(scanBytes, name));
  }
  const exactPage = await storage.scan({ prefix: key(0), limit: 1 });
  const scan = {
    default: await pages(storage),
    limit100: await pages(storage, 100),
    limit1000: await pages(storage, 1_000),
    limit5000: await pages(storage, 5_000),
    limit0: (await storage.scan({ prefix: "scan:", limit: 0 })).entries.length,
    afterExact: (await storage.scan({ prefix: "scan:", after: "scan:0500", limit: 1 })).entries[0]
      ?.key,
    afterMissing: (await storage.scan({ prefix: "scan:", after: "scan:0500a", limit: 1 }))
      .entries[0]?.key,
    afterLast: await storage.scan({ prefix: "scan:", after: key(count - 1) }),
    exactPage: { count: exactPage.entries.length, next: exactPage.next },
  };
  const sizeAttempts = [];
  for (let bytes = 4 * 1024 * 1024; bytes <= cap; bytes *= 2) {
    const id = `max:${bytes}`;
    sizeAttempts.push(await trial(storage, bytes, id));
    await storage.remove(`trial:${id}`);
  }
  const persistence = { pid: process.pid, tag: "durable-200KiB" };
  await storage.set("restart:marker", persistence);
  await storage.set("restart:value", value(204_800, persistence.tag));
  await storage.set("restart:removed", true);
  await storage.remove("restart:removed");
  assert.equal(await storage.get("restart:removed"), undefined);
  return { pid: process.pid, warmup, latency, scan, sizeAttempts, cap };
}

export default {
  id: "om-spike.s3",
  async setup(ctx) {
    const out = process.env.OM_S3_OUT;
    const phase = process.env.OM_S3_PHASE;
    if (!out || (phase !== "seed" && phase !== "reopen"))
      throw new Error("S3 configuration missing");
    try {
      const record =
        phase === "seed"
          ? await bench(ctx.storage)
          : {
              readerPID: process.pid,
              marker: await ctx.storage.get("restart:marker"),
              valueMatches:
                (await ctx.storage.get("restart:value")) === value(204_800, "durable-200KiB"),
              scanEntryMatches: (await ctx.storage.get(key(500))) === value(scanBytes, key(500)),
              removedStillMissing: (await ctx.storage.get("restart:removed")) === undefined,
            };
      writeFileSync(path.join(out, `${phase}.json`), `${JSON.stringify(record, null, 2)}\n`);
    } catch (error) {
      writeFileSync(path.join(out, "error.json"), JSON.stringify({ phase, error: String(error) }));
      throw error;
    }
  },
} satisfies Plugin.Plugin;
