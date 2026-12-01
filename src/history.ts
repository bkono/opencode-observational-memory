import { type ForkBoundary, type ForkData, recordJson } from "./records.ts";
import type { HistoryIndex, IndexEntry, MemorySnapshot } from "./store.ts";

type CompactionReason = "manual" | "auto";
export type Checkpoint =
  | { readonly status: "running" | "failed"; readonly reason: CompactionReason }
  | {
      readonly status: "completed";
      readonly native: boolean;
      readonly preparation?: string;
      readonly keepID?: string;
    };

export interface Row {
  readonly id: string;
  readonly type: string;
  readonly created: number;
  readonly checkpoint?: Checkpoint;
}

export function matchingPreparation(snapshot: MemorySnapshot, rows: readonly Row[]) {
  const { preparation, aliases } = snapshot;
  const first = rows[0];
  if (!preparation || preparation.published || first?.checkpoint?.status !== "completed") return;
  const id = aliases.get(first.id) ?? first.id;
  if (id === preparation.base || first.checkpoint.preparation !== preparation.id) return;
  if (preparation.checkpoint !== undefined && id !== preparation.checkpoint) return;
  return preparation;
}

const fingerprint = (type: string, created: number) => `${type}:${created}`;

class PrefixMax {
  private readonly tree: Uint32Array;

  constructor(length: number) {
    this.tree = new Uint32Array(length + 1);
  }

  before(end: number): number {
    let max = 0;
    for (let i = end; i > 0; i -= i & -i) max = Math.max(max, this.tree[i] ?? 0);
    return max;
  }

  add(pos: number, value: number): void {
    for (let i = pos + 1; i < this.tree.length; i += i & -i)
      this.tree[i] = Math.max(value, this.tree[i] ?? 0);
  }
}

function matchesFor(entries: readonly IndexEntry[], rows: readonly Row[]) {
  const positions = new Map<string, number[]>();
  for (const [i, [, type, created]] of entries.entries()) {
    const key = fingerprint(type, created);
    const group = positions.get(key);
    if (group) group.push(i);
    else positions.set(key, [i]);
  }
  return rows.map(({ id, type, created }) =>
    (positions.get(fingerprint(type, created)) ?? []).map((i) => ({
      id,
      i,
      left: 0,
      right: 0,
    })),
  );
}

function bindSpan(
  entries: readonly IndexEntry[],
  rows: readonly Row[],
  aliases: Map<string, string>,
) {
  if (!entries.length || !rows.length) return;
  const matches = matchesFor(entries, rows);
  const left = new PrefixMax(entries.length);
  for (const ofRow of matches) {
    for (const m of ofRow) m.left = left.before(m.i) + 1;
    for (const m of ofRow) left.add(m.i, m.left);
  }
  const right = new PrefixMax(entries.length);
  for (const ofRow of matches.toReversed()) {
    for (const m of ofRow) m.right = right.before(entries.length - 1 - m.i) + 1;
    for (const m of ofRow) right.add(entries.length - 1 - m.i, m.right);
  }
  const longest = left.before(entries.length);
  const ranks = new Map<number, { id: string; i: number } | null>();
  for (const ofRow of matches) {
    for (const m of ofRow) {
      if (m.left + m.right - 1 === longest) ranks.set(m.left, ranks.has(m.left) ? null : m);
    }
  }
  for (const pair of ranks.values()) {
    const entry = pair && entries[pair.i];
    if (entry) aliases.set(pair.id, entry[0]);
  }
}

export function bindAliases(
  index: HistoryIndex,
  known: ReadonlyMap<string, string>,
  rows: readonly Row[],
  canMatch: (row: Row) => boolean = () => true,
): Map<string, string> {
  const fixed = rows.flatMap(({ id }, r) => {
    const i = index.pos.get(known.get(id) ?? id);
    return i === undefined ? [] : [{ id, r, i }];
  });
  const aliases = new Map(known);
  if (fixed.some(({ i }, at) => i <= (fixed[at - 1]?.i ?? -1))) return aliases;
  let firstRow = 0;
  let firstPosition = 0;
  for (const { id, r, i } of fixed) {
    bindSpan(
      index.entries.slice(firstPosition, i),
      rows.slice(firstRow, r).filter(canMatch),
      aliases,
    );
    const canon = index.entries[i]?.[0];
    if (canon && canon !== id) aliases.set(id, canon);
    firstRow = r + 1;
    firstPosition = i + 1;
  }
  bindSpan(index.entries.slice(firstPosition), rows.slice(firstRow).filter(canMatch), aliases);
  return aliases;
}

function afterCreated(index: HistoryIndex, created: number): number {
  const next = index.entries.findIndex(([, , at]) => at > created);
  return next < 0 ? index.entries.length : next;
}

export function firstDeleted(
  snapshot: MemorySnapshot,
  rows: readonly Row[],
  aliases: ReadonlyMap<string, string>,
): string | undefined {
  const { index, lastAnchor } = snapshot;
  if (!lastAnchor) return;
  const present = new Set(rows.map(({ id }) => aliases.get(id) ?? id));
  if (present.has(lastAnchor)) return;
  const first = rows[0];
  let start = 0;
  if (first?.type === "compaction") {
    const position = index.pos.get(aliases.get(first.id) ?? first.id);
    start = position === undefined ? afterCreated(index, first.created) : position + 1;
  }
  return index.entries.slice(start).find(([id]) => !present.has(id))?.[0];
}

interface ForkSeed {
  readonly anchor?: string;
  readonly seen: readonly IndexEntry[];
  readonly change: { readonly kind: "fork" } & ForkData;
}

export function seedFork(
  source: MemorySnapshot,
  from: string,
  boundary: ForkBoundary,
  forkRows: readonly Row[],
  boundaryRow?: Row,
): ForkSeed {
  const { index } = source;
  const position = index.pos.get(source.aliases.get(boundary.messageID) ?? boundary.messageID);
  const end =
    position !== undefined
      ? position + Number(boundary.type === "through")
      : boundaryRow
        ? afterCreated(index, boundaryRow.created)
        : index.entries.length;
  const entries = index.entries.slice(0, end);
  const eligible: HistoryIndex = { entries, pos: new Map(entries.map(([id], i) => [id, i])) };
  const aliases = bindAliases(eligible, new Map(), forkRows);
  const bound = new Set(aliases.values());
  const lastBound = eligible.entries.findLastIndex(([id]) => bound.has(id));
  const checkpoint = forkRows[0]?.type === "compaction" ? forkRows[0] : undefined;
  const checkpointId = checkpoint && aliases.get(checkpoint.id);
  const hidden = checkpoint
    ? ((checkpointId ? index.pos.get(checkpointId) : undefined) ??
      afterCreated(index, checkpoint.created))
    : 0;
  const indexed = new Set(entries.map(([, type, created]) => fingerprint(type, created)));
  const anyCandidate = forkRows.some(({ type, created }) =>
    indexed.has(fingerprint(type, created)),
  );
  const zeroBindingTip =
    !anyCandidate && checkpoint && (position !== undefined || boundaryRow) ? end : hidden;
  const inherited = eligible.entries
    .slice(0, Math.max(lastBound + 1, zeroBindingTip))
    .filter(([id], i) => bound.has(id) || i < zeroBindingTip);
  const kept = new Set(inherited.map(([id]) => id));
  const records = source.live
    .filter(({ anchor }) => anchor !== undefined && kept.has(anchor))
    .map(recordJson);

  const sourceAliases = new Map([...source.aliases].filter(([, canon]) => kept.has(canon)));
  const inheritedIds = new Set(source.ancestry.flatMap(({ aliases }) => [...aliases.values()]));
  for (const [id] of inherited) if (!inheritedIds.has(id)) sourceAliases.set(id, id);
  return {
    anchor: inherited.at(-1)?.[0],
    seen: inherited,
    change: {
      kind: "fork",
      from,
      boundary,
      aliases: [...aliases],
      ancestry: [
        { sessionID: from, aliases: [...sourceAliases] },
        ...source.ancestry.map(({ sessionID, aliases }) => ({ sessionID, aliases: [...aliases] })),
      ],
      records,
    },
  };
}
