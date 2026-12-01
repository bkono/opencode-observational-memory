import {
  type ActivationTrigger,
  applyActivation,
  applyBuffer,
  applyDiscard,
  applyPrefixChange,
  type Chunk,
  EMPTY_STATE,
  type EngineState,
  exemptUnitIds,
  type UnitInput,
} from "./engine/index.ts";

interface TaskFields {
  readonly task?: string;
  readonly suggestion?: string;
}

export interface ObservationText extends TaskFields {
  readonly observations: string;
  readonly observationTokens: number;
}

interface RecordBoundary {
  readonly anchor: string;
  readonly at: number;
}

export interface ChunkRecord extends Chunk, ObservationText, RecordBoundary {
  readonly kind: "chunk";
  readonly range: string;
  readonly model?: string;
  readonly title?: string;
}

interface Discard {
  readonly kind: "discard";
  readonly chunkIds: readonly string[];
}

interface DiscardRecord extends Discard {
  readonly at: number;
}

interface ActivationRecord extends RecordBoundary {
  readonly kind: "activation";
  readonly chunkIds: readonly string[];
  readonly trigger: ActivationTrigger;
  readonly exempt: readonly string[];
}

interface ReflectionModel {
  readonly model?: string;
  readonly level?: 1 | 2 | 3 | 4;
}

export interface ReflectionCandidate extends ObservationText, ReflectionModel {
  readonly id: string;
  readonly basis: {
    readonly reflectionId?: string;
    readonly chunkIds: readonly string[];
  };
}

interface ReflectionRecord extends ObservationText, ReflectionModel, RecordBoundary {
  readonly kind: "reflection";
  readonly id: string;
  readonly foldedChunkIds: readonly string[];
  readonly exempt: readonly string[];
}

export type OmRecord = ChunkRecord | DiscardRecord | ActivationRecord | ReflectionRecord;

export interface SectionInputs extends TaskFields {
  readonly chunks: readonly ChunkRecord[];
  readonly reflection?: ReflectionRecord;
}

export interface MemorySnapshot {
  readonly engine: EngineState<ChunkRecord>;
  readonly hint: TaskFields;
  readonly section?: SectionInputs;
}

const EMPTY: MemorySnapshot = { engine: { ...EMPTY_STATE, buffered: [] }, hint: {} };

function fold(state: MemorySnapshot, record: OmRecord): MemorySnapshot {
  const { engine, hint, section } = state;
  switch (record.kind) {
    case "chunk":
      return {
        ...state,
        engine: applyBuffer(engine, record),
        hint: { task: record.task || hint.task, suggestion: record.suggestion || hint.suggestion },
      };
    case "discard":
      return { ...state, engine: applyDiscard(engine, record.chunkIds) };
    case "activation": {
      const chunks = findChunks(engine.buffered, record.chunkIds);
      return {
        engine: applyActivation(engine, chunks, new Set(record.exempt)),
        hint,
        section: {
          chunks: [...(section?.chunks ?? []), ...chunks],
          reflection: section?.reflection,
          task: hint.task ?? section?.task,
          suggestion: hint.suggestion ?? section?.suggestion,
        },
      };
    }
    case "reflection": {
      const folded = new Set(record.foldedChunkIds);
      const chunks = section?.chunks.filter(({ id }) => !folded.has(id)) ?? [];
      return {
        hint: { task: record.task || hint.task, suggestion: record.suggestion || hint.suggestion },
        engine: {
          ...applyPrefixChange(engine, new Set(record.exempt)),
          observationTokens:
            record.observationTokens +
            chunks.reduce((total, chunk) => total + chunk.observationTokens, 0),
        },
        section: {
          chunks,
          reflection: record,
          task: record.task || section?.task,
          suggestion: record.suggestion || section?.suggestion,
        },
      };
    }
  }
}

export function replay(records: readonly OmRecord[]): MemorySnapshot {
  return records.reduce(fold, EMPTY);
}

function findChunks(buffered: readonly ChunkRecord[], ids: readonly string[]): ChunkRecord[] {
  const byId = new Map(buffered.map((chunk) => [chunk.id, chunk]));
  return ids.map((id) => {
    const chunk = byId.get(id);
    if (!chunk) throw new Error("Activation references a chunk that is not buffered");
    return chunk;
  });
}

export type AnchoredMemoryChange =
  | { readonly kind: "buffer"; readonly chunk: Omit<ChunkRecord, keyof RecordBoundary | "kind"> }
  | {
      readonly kind: "activate";
      readonly chunkIds: readonly string[];
      readonly trigger: ActivationTrigger;
      readonly visibleUnits: readonly UnitInput[];
    }
  | {
      readonly kind: "reflect";
      readonly candidate: ReflectionCandidate;
      readonly visibleUnits: readonly UnitInput[];
    };

type CommitInput = { sessionId: string; at: number } & (
  | { anchor: string; change: AnchoredMemoryChange }
  | { anchor?: never; change: Discard }
);

export interface MemoryStore {
  read(sessionId: string): Promise<MemorySnapshot>;
  commit(input: CommitInput): Promise<MemorySnapshot>;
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

function nextRecord(snapshot: MemorySnapshot, input: CommitInput): OmRecord | undefined {
  if (input.anchor === undefined) return { ...input.change, at: input.at };
  const { change, anchor, at } = input;
  const boundary = { anchor, at };
  switch (change.kind) {
    case "buffer":
      return { ...change.chunk, kind: "chunk", ...boundary };
    case "activate": {
      if (change.chunkIds.length === 0) return;
      return {
        kind: "activation",
        chunkIds: change.chunkIds,
        trigger: change.trigger,
        exempt: [...exemptUnitIds(change.visibleUnits)],
        ...boundary,
      };
    }
    case "reflect": {
      const { candidate, visibleUnits } = change;
      if (!reflectionIsLive(candidate, snapshot.section)) return;
      const { basis, ...text } = candidate;
      return {
        ...text,
        task: text.task || undefined,
        suggestion: text.suggestion || undefined,
        kind: "reflection",
        foldedChunkIds: [
          ...(snapshot.section?.reflection?.foldedChunkIds ?? []),
          ...basis.chunkIds,
        ],
        exempt: [...exemptUnitIds(visibleUnits)],
        ...boundary,
      };
    }
  }
}

export function createMemoryStore(): MemoryStore & {
  records(sessionId: string): readonly OmRecord[];
} {
  const logs = new Map<string, { records: OmRecord[]; state: MemorySnapshot }>();
  return {
    read: async (sessionId) => logs.get(sessionId)?.state ?? EMPTY,
    async commit(input) {
      const { sessionId, change } = input;
      const log = logs.get(sessionId) ?? { records: [], state: EMPTY };
      if (
        (change.kind === "buffer" &&
          log.records.some((r) => r.kind === "chunk" && r.id === change.chunk.id)) ||
        (change.kind === "reflect" &&
          log.records.some((r) => r.kind === "reflection" && r.id === change.candidate.id))
      ) {
        return log.state;
      }
      const record = nextRecord(log.state, input);
      if (record) {
        const next = fold(log.state, record);
        log.records.push(record);
        log.state = next;
        logs.set(sessionId, log);
      }
      return log.state;
    },
    records: (sessionId) => logs.get(sessionId)?.records.slice() ?? [],
  };
}
