import { randomBytes } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import {
  type ActivationTrigger,
  applyActivation,
  applyBuffer,
  applyDiscard,
  applyPrefixChange,
  EMPTY_STATE,
  type EngineState,
  exemptUnitIds,
  type UnitInput,
} from "./engine/index.ts";
import {
  type ChunkRecord,
  type DataRecord,
  type Envelope,
  type ForkData,
  type HostStateSnapshot,
  type IndexEntry,
  type OmRecord,
  type PreparationRecord,
  parseRecord,
  RECORD_VERSION,
  type ReflectionRecord,
  recordHeader,
  recordJson,
} from "./records.ts";

export type { ChunkRecord, IndexEntry, OmRecord } from "./records.ts";

type StorageDomain = Plugin.Context["storage"];
type StorageValue = Parameters<StorageDomain["set"]>[1];

export interface ObservationText {
  readonly observations: string;
  readonly observationTokens: number;
}

export interface ReflectionCandidate extends ObservationText {
  readonly id: string;
  readonly model?: string;
  readonly level?: 1 | 2 | 3 | 4;
  readonly basis: {
    readonly reflectionId?: string;
    readonly chunkIds: readonly string[];
  };
}

export interface SectionInputs {
  readonly at: number;
  readonly hostState?: HostStateSnapshot;
  readonly chunks: readonly ChunkRecord[];
  readonly reflection?: ReflectionRecord;
}

interface Projection {
  readonly engine: EngineState<ChunkRecord>;
  readonly section?: SectionInputs;
  readonly preparation?: PreparationRecord & { readonly published: boolean };
}

export interface HistoryIndex {
  readonly entries: readonly IndexEntry[];
  readonly pos: ReadonlyMap<string, number>;
}

type Aliases = ReadonlyMap<string, string>;

export interface MemorySnapshot extends Projection {
  readonly index: HistoryIndex;
  readonly aliases: Aliases;
  readonly ancestry: readonly { sessionID: string; aliases: Aliases }[];
  readonly live: readonly DataRecord[];
  readonly lastAnchor?: string;
  readonly nextSeq: number;
  readonly readOnly?: "version" | "writer-conflict";
}

const EMPTY_PROJECTION: Projection = {
  engine: { ...EMPTY_STATE, buffered: [] },
  section: undefined,
  preparation: undefined,
};
const EMPTY: MemorySnapshot = {
  ...EMPTY_PROJECTION,
  index: { entries: [], pos: new Map() },
  aliases: new Map(),
  ancestry: [],
  live: [],
  nextSeq: 0,
};

function foldData(state: Projection, record: DataRecord): Projection {
  const { engine, section } = state;
  switch (record.kind) {
    case "unknown":
      return state;
    case "preparation":
      return { ...state, preparation: { ...record, published: false } };
    case "chunk": {
      const covered = new Set([
        ...engine.observedUnitIds,
        ...engine.buffered.flatMap(({ unitIds }) => unitIds),
      ]);
      if (
        engine.buffered.some(({ id }) => id === record.id) ||
        record.unitIds.some((id) => covered.has(id)) ||
        new Set(record.unitIds).size !== record.unitIds.length
      ) {
        return state;
      }
      return {
        ...state,
        engine: applyBuffer(engine, record),
      };
    }
    case "discard":
      return { ...state, engine: applyDiscard(engine, record.chunkIds) };
    case "day":
      if (!section) return state;
      return { ...state, section: { ...section, at: record.at, hostState: record.hostState } };
    case "activation": {
      const buffered = new Map(engine.buffered.map((chunk) => [chunk.id, chunk]));
      const chunks = [...new Set(record.chunkIds)].flatMap((id) => buffered.get(id) ?? []);
      if (!chunks.length) return state;
      return {
        ...state,
        preparation:
          state.preparation && state.preparation.id === record.preparation
            ? { ...state.preparation, published: true }
            : state.preparation,
        engine: applyActivation(engine, chunks, new Set(record.exempt)),
        section: {
          at: record.at,
          hostState: record.hostState,
          chunks: [...(section?.chunks ?? []), ...chunks],
          reflection: section?.reflection,
        },
      };
    }
    case "reflection": {
      const folded = new Set(record.foldedChunkIds);
      const chunks = section?.chunks.filter(({ id }) => !folded.has(id)) ?? [];
      return {
        ...state,
        engine: {
          ...applyPrefixChange(engine, new Set(record.exempt)),
          observationTokens:
            record.observationTokens +
            chunks.reduce((total, chunk) => total + chunk.observationTokens, 0),
        },
        section: {
          at: record.at,
          hostState: record.hostState,
          chunks,
          reflection: record,
        },
      };
    }
  }
}

function indexFrom(entries: readonly IndexEntry[]): HistoryIndex {
  return { entries, pos: new Map(entries.map(([id], i) => [id, i])) };
}

function extendIndex(index: HistoryIndex, seen: readonly IndexEntry[]): HistoryIndex {
  if (!seen.length) return index;
  const before = new Map<string, IndexEntry[]>();
  const added = new Set<string>();
  let trailing: IndexEntry[] = [];
  for (const entry of seen) {
    const [id] = entry;
    if (index.pos.has(id)) {
      if (!trailing.length) continue;
      const previous = before.get(id);
      before.set(id, previous ? [...previous, ...trailing] : trailing);
      trailing = [];
    } else if (!added.has(id)) {
      added.add(id);
      trailing.push(entry);
    }
  }
  if (!added.size) return index;
  if (!before.size) return indexFrom([...index.entries, ...trailing]);
  const entries = index.entries.flatMap((entry) => [...(before.get(entry[0]) ?? []), entry]);
  return indexFrom([...entries, ...trailing]);
}

function seenDelta(index: HistoryIndex, visible: readonly IndexEntry[], end: number): IndexEntry[] {
  const delta: IndexEntry[] = [];
  let needsRightNeighbor = false;
  for (const entry of visible) {
    const pos = index.pos.get(entry[0]);
    if (pos === undefined) {
      delta.push(entry);
      needsRightNeighbor = true;
    } else if (pos < end && needsRightNeighbor) {
      delta.push(entry);
      needsRightNeighbor = false;
    }
  }
  return delta;
}

function fold(state: MemorySnapshot, record: OmRecord): MemorySnapshot {
  const nextSeq = record.seq + 1;
  if (record.kind === "rewind") {
    const cut = state.index.pos.get(record.to);
    if (cut === undefined) return { ...state, nextSeq };
    const live = state.live.filter(({ anchor }) => {
      const position = anchor === undefined ? undefined : state.index.pos.get(anchor);
      return position === undefined || position < cut;
    });
    const index = extendIndex(indexFrom(state.index.entries.slice(0, cut)), record.seen);
    return {
      ...state,
      ...live.reduce(foldData, EMPTY_PROJECTION),
      index,
      live,
      nextSeq,
      lastAnchor: record.anchor ?? index.entries.at(-1)?.[0],
    };
  }
  if (record.kind === "fork") {
    const live = record.records.flatMap((value) => {
      const entry = parseRecord(value);
      return !entry || entry.kind === "fork" || entry.kind === "rewind" ? [] : [entry];
    });
    return {
      ...state,
      ...live.reduce(foldData, EMPTY_PROJECTION),
      index: extendIndex(EMPTY.index, record.seen),
      lastAnchor: record.anchor,
      aliases: new Map(record.aliases),
      ancestry: record.ancestry.map(({ sessionID, aliases }) => ({
        sessionID,
        aliases: new Map(aliases),
      })),
      live,
      nextSeq,
    };
  }
  const index = extendIndex(state.index, record.seen);
  return {
    ...state,
    ...foldData(state, record),
    index: record.kind === "preparation" ? extendIndex(index, record.kept) : index,
    lastAnchor: record.anchor ?? state.lastAnchor,
    live: [...state.live, record],
    nextSeq,
  };
}

export function replay(values: readonly unknown[]): MemorySnapshot {
  let state = EMPTY;
  for (const value of values) {
    const header = recordHeader.safeParse(value);
    if (header.success && header.data.v > RECORD_VERSION) return { ...EMPTY, readOnly: "version" };
    const record = parseRecord(value);
    if (record && record.seq >= state.nextSeq) state = fold(state, record);
  }
  return state;
}

export type ChunkDraft = Omit<ChunkRecord, keyof Envelope | "kind">;
type PreparationDraft = Omit<PreparationRecord, keyof Envelope | "kind">;
export type AnchoredMemoryChange =
  | { readonly kind: "buffer"; readonly chunk: ChunkDraft }
  | ({ readonly kind: "prepare" } & PreparationDraft)
  | { readonly kind: "day"; readonly hostState?: HostStateSnapshot }
  | {
      readonly kind: "activate";
      readonly chunkIds: readonly string[];
      readonly trigger: ActivationTrigger;
      readonly visibleUnits: readonly UnitInput[];
      readonly preparation?: string;
      readonly hostState?: HostStateSnapshot;
    }
  | {
      readonly kind: "reflect";
      readonly candidate: ReflectionCandidate;
      readonly visibleUnits: readonly UnitInput[];
      readonly hostState?: HostStateSnapshot;
    };

type CommitInput = {
  sessionId: string;
  at: number;
  seen?: readonly IndexEntry[];
} & (
  | { anchor: string; change: AnchoredMemoryChange }
  | {
      anchor?: string;
      change:
        | { readonly kind: "discard"; readonly chunkIds: readonly string[] }
        | { readonly kind: "rewind"; readonly to: string; readonly source: "history" | "event" }
        | ({ readonly kind: "fork" } & ForkData);
    }
);

export interface MemoryStore {
  read(sessionId: string): Promise<MemorySnapshot>;
  inspect(sessionId: string): Promise<MemorySnapshot>;
  refresh(sessionId: string, onReload?: () => void): Promise<MemorySnapshot>;
  commit(input: CommitInput, onReload?: () => void): Promise<MemorySnapshot>;
}

export function publicationChange(
  preparation: PreparationRecord,
  visibleUnits: readonly UnitInput[],
) {
  return {
    kind: "activate",
    trigger: "compaction",
    preparation: preparation.id,
    chunkIds: preparation.chunkIds,
    visibleUnits,
    hostState: preparation.hostState,
  } satisfies AnchoredMemoryChange;
}

export function withPublication(
  snapshot: MemorySnapshot,
  preparation: PreparationRecord,
  units: readonly UnitInput[],
  at = preparation.at,
): MemorySnapshot {
  const record = nextRecord(snapshot, {
    at,
    anchor: preparation.keep,
    change: publicationChange(preparation, units),
  });
  return record?.kind === "activation" ? { ...snapshot, ...foldData(snapshot, record) } : snapshot;
}

export function reflectionIsLive(
  candidate: ReflectionCandidate,
  section: SectionInputs | undefined,
): boolean {
  return (
    section !== undefined &&
    candidate.basis.reflectionId === section.reflection?.id &&
    candidate.basis.chunkIds.every((id) => section.chunks.some((chunk) => chunk.id === id))
  );
}

function nextRecord(
  snapshot: MemorySnapshot,
  input: Pick<CommitInput, "anchor" | "at" | "change" | "seen">,
): OmRecord | undefined {
  const { change, anchor, at } = input;
  const { nextSeq: seq, index } = snapshot;
  const end = change.kind === "rewind" ? index.pos.get(change.to) : index.entries.length;
  const seen = input.seen && end !== undefined ? seenDelta(index, input.seen, end) : [];
  const base = { v: RECORD_VERSION, seq, anchor, at, seen } satisfies Envelope;
  switch (change.kind) {
    case "discard":
      return { ...change, ...base, anchor: anchor ?? snapshot.lastAnchor };
    case "rewind":
      if (snapshot.index.pos.has(change.to)) return { ...change, ...base };
      return;
    case "fork":
      if (seq === 0) return { ...change, ...base, seq };
      return;
    case "buffer":
      if (snapshot.live.some((r) => r.kind === "chunk" && r.id === change.chunk.id)) return;
      return { ...change.chunk, kind: "chunk", ...base };
    case "prepare":
      return { ...change, kind: "preparation", ...base };
    case "day":
      if (snapshot.section) return { ...change, ...base };
      return;
    case "activate":
      if (
        change.preparation !== undefined &&
        (snapshot.preparation?.id !== change.preparation || snapshot.preparation.published)
      )
        return;
      if (!change.chunkIds.some((id) => snapshot.engine.buffered.some((chunk) => chunk.id === id)))
        return;
      return {
        kind: "activation",
        chunkIds: change.chunkIds,
        trigger: change.trigger,
        preparation: change.preparation,
        hostState: change.hostState,
        exempt: [...exemptUnitIds(change.visibleUnits)],
        ...base,
      };
    case "reflect": {
      const { candidate, visibleUnits } = change;
      if (
        !reflectionIsLive(candidate, snapshot.section) ||
        snapshot.live.some((r) => r.kind === "reflection" && r.id === candidate.id)
      )
        return;
      const { basis, ...text } = candidate;
      return {
        ...text,
        kind: "reflection",
        hostState: change.hostState,
        foldedChunkIds: [
          ...(snapshot.section?.reflection?.foldedChunkIds ?? []),
          ...basis.chunkIds,
        ],
        exempt: [...exemptUnitIds(visibleUnits)],
        ...base,
      };
    }
  }
}

const prefixFor = (sessionId: string) => `om/v1/${sessionId}/r/`;
const suffix = /^(\d{10})\.([a-f0-9]{8})$/;
type Log = { records: OmRecord[]; state: MemorySnapshot; lastKey?: string };

export function createStore(
  storage: StorageDomain,
  writer = randomBytes(4).toString("hex"),
): MemoryStore & { records(sessionId: string): readonly OmRecord[] } {
  if (!/^[a-f0-9]{8}$/.test(writer)) throw new Error("Invalid OM writer nonce");
  const logs = new Map<string, Promise<Log>>();
  const opened = new Map<string, Log>();
  const tails = new Map<string, Promise<unknown>>();

  async function scan(sessionId: string): Promise<Log> {
    const prefix = prefixFor(sessionId);
    const records: OmRecord[] = [];
    const writers = new Map<number, string>();
    let state = EMPTY;
    let after: string | undefined;
    let lastKey: string | undefined;
    do {
      const page = await storage.scan({ prefix, after, limit: 1000 });
      for (const { key, value } of page.entries) {
        lastKey = key;
        const match = suffix.exec(key.slice(prefix.length));
        const header = recordHeader.safeParse(value);
        if (!match?.[2] || !header.success || Number(match[1]) !== header.data.seq) continue;
        const { seq, v } = header.data;
        if (v > RECORD_VERSION) return { records: [], state: { ...EMPTY, readOnly: "version" } };
        const record = parseRecord(value);
        if (!record) continue;
        const previous = writers.get(seq);
        if (previous && previous !== match[2])
          return { records: [], state: { ...EMPTY, readOnly: "writer-conflict" } };
        writers.set(seq, match[2]);
        records.push(record);
        state = fold(state, record);
      }
      after = page.next;
    } while (after !== undefined);
    return { records, state, lastKey };
  }

  function loadLog(sessionId: string): Promise<Log> {
    const load = scan(sessionId).then(
      (log) => {
        opened.set(sessionId, log);
        return log;
      },
      (error: unknown) => {
        logs.delete(sessionId);
        throw error;
      },
    );
    logs.set(sessionId, load);
    return load;
  }

  function readLog(sessionId: string): Promise<Log> {
    return logs.get(sessionId) ?? loadLog(sessionId);
  }

  async function changed(sessionId: string, log: Log): Promise<boolean> {
    if (log.state.readOnly) return false;
    const prefix = prefixFor(sessionId);
    const { entries } = await storage.scan({
      prefix,
      after: log.lastKey?.slice(0, prefix.length + 10),
      limit: 2,
    });
    return entries.some(({ key }) => key !== log.lastKey);
  }

  async function latestLog(sessionId: string, onReload?: () => void): Promise<Log> {
    const cached = logs.get(sessionId);
    if (!cached) return loadLog(sessionId);
    const log = await cached;
    if (!(await changed(sessionId, log))) return log;
    onReload?.();
    return loadLog(sessionId);
  }

  function serialize<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const pending = (tails.get(sessionId) ?? Promise.resolve()).then(work);
    const tail = pending.catch(() => {});
    tails.set(sessionId, tail);
    void tail.then(() => {
      if (tails.get(sessionId) === tail) tails.delete(sessionId);
    });
    return pending;
  }

  return {
    read: async (sessionId) => (await readLog(sessionId)).state,
    inspect: (sessionId) =>
      serialize(sessionId, async () => {
        const log = await logs.get(sessionId);
        if (log && !(await changed(sessionId, log))) return log.state;
        return (await scan(sessionId)).state;
      }),
    refresh: (sessionId, onReload) =>
      serialize(sessionId, async () => (await latestLog(sessionId, onReload)).state),
    commit(input, onReload) {
      const { sessionId } = input;
      return serialize(sessionId, async () => {
        let reloaded = false;
        const log = await latestLog(sessionId, () => {
          reloaded = true;
          onReload?.();
        });
        if (log.state.readOnly) throw new Error(`OM storage is read-only: ${log.state.readOnly}`);
        if (reloaded && onReload) throw new Error("OM storage changed after work was prepared");
        const record = nextRecord(log.state, input);
        if (!record) return log.state;
        const value = recordJson(record);
        const parsed = parseRecord(value);
        if (!parsed) throw new Error("Invalid OM record");
        const next = fold(log.state, parsed);
        const key = `${prefixFor(sessionId)}${String(record.seq).padStart(10, "0")}.${writer}`;
        await storage.set(key, value);
        log.records.push(parsed);
        log.state = next;
        if (log.lastKey === undefined || log.lastKey < key) log.lastKey = key;
        return next;
      });
    },
    records: (sessionId: string): readonly OmRecord[] =>
      opened.get(sessionId)?.records.slice() ?? [],
  };
}

export function memoryStorage(): StorageDomain {
  const entries = new Map<string, StorageValue>();
  const copy = (value: StorageValue): StorageValue => JSON.parse(JSON.stringify(value));
  const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
  return {
    async get(key) {
      const value = entries.get(key);
      return value === undefined ? undefined : copy(value);
    },
    async set(key, value) {
      entries.set(key, copy(value));
    },
    async remove(key) {
      entries.delete(key);
    },
    async scan({ prefix, after, limit }) {
      const max = Number.isNaN(limit) ? 100 : Math.min(Math.max(Math.floor(limit ?? 100), 1), 1000);
      const page = [...entries]
        .filter(
          ([key]) => key.startsWith(prefix) && (after === undefined || compare(key, after) > 0),
        )
        .sort(([a], [b]) => compare(a, b))
        .slice(0, max + 1);
      const selected = page.slice(0, max).map(([key, value]) => ({ key, value: copy(value) }));
      return page.length > max
        ? { entries: selected, next: selected.at(-1)?.key }
        : { entries: selected };
    },
  };
}

export const createMemoryStore = () => createStore(memoryStorage());
