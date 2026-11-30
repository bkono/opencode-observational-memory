import {
  type ActivationTrigger,
  applyActivation,
  applyPrefixChange,
  type Chunk,
  EMPTY_STATE,
  type EngineState,
  exemptUnitIds,
  type UnitInput,
} from "./engine/index.ts";

export interface ObservationText {
  readonly observations: string;
  readonly observationTokens: number;
  readonly task?: string;
  readonly suggestion?: string;
}

interface RecordBoundary {
  readonly anchor: string;
  readonly at: number;
}

export interface ChunkRecord extends Chunk, ObservationText, RecordBoundary {
  readonly kind: "chunk";
  readonly range: string;
}

interface ActivationRecord extends RecordBoundary {
  readonly kind: "activation";
  readonly chunkIds: readonly string[];
  readonly trigger: ActivationTrigger;
  readonly exempt: readonly string[];
}

export interface ReflectionCandidate extends ObservationText {
  readonly id: string;
  readonly basis: {
    readonly reflectionId?: string;
    readonly chunkIds: readonly string[];
  };
}

interface ReflectionRecord extends ObservationText, RecordBoundary {
  readonly kind: "reflection";
  readonly id: string;
  readonly foldedChunkIds: readonly string[];
  readonly exempt: readonly string[];
}

export type OmRecord = ChunkRecord | ActivationRecord | ReflectionRecord;

export interface SectionInputs {
  readonly chunks: readonly ChunkRecord[];
  readonly reflection?: ReflectionRecord;
  readonly task?: string;
  readonly suggestion?: string;
}

export interface MemorySnapshot {
  readonly engine: EngineState<ChunkRecord>;
  readonly section?: SectionInputs;
}

interface Fold {
  readonly view: MemorySnapshot;
  readonly latestTask?: string;
  readonly latestSuggestion?: string;
}

const EMPTY: Fold = { view: { engine: { ...EMPTY_STATE, buffered: [] } } };

function fold(state: Fold, record: OmRecord): Fold {
  const { engine, section } = state.view;
  switch (record.kind) {
    case "chunk":
      return {
        view: {
          ...state.view,
          engine: { ...engine, buffered: [...engine.buffered, record] },
        },
        latestTask: record.task || state.latestTask,
        latestSuggestion: record.suggestion || state.latestSuggestion,
      };
    case "activation": {
      const chunks = findChunks(engine.buffered, record.chunkIds);
      return {
        ...state,
        view: {
          engine: applyActivation(engine, chunks, new Set(record.exempt)),
          section: {
            chunks: [...(section?.chunks ?? []), ...chunks],
            reflection: section?.reflection,
            task: state.latestTask,
            suggestion: state.latestSuggestion,
          },
        },
      };
    }
    case "reflection": {
      const folded = new Set(record.foldedChunkIds);
      const chunks = section?.chunks.filter(({ id }) => !folded.has(id)) ?? [];
      const latestTask = record.task || state.latestTask;
      const latestSuggestion = record.suggestion || state.latestSuggestion;
      return {
        latestTask,
        latestSuggestion,
        view: {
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
        },
      };
    }
  }
}

export function replay(records: readonly OmRecord[]): MemorySnapshot {
  return records.reduce(fold, EMPTY).view;
}

function findChunks(buffered: readonly ChunkRecord[], ids: readonly string[]): ChunkRecord[] {
  const byId = new Map(buffered.map((chunk) => [chunk.id, chunk]));
  return ids.map((id) => {
    const chunk = byId.get(id);
    if (!chunk) throw new Error("Activation references a chunk that is not buffered");
    return chunk;
  });
}

type MemoryChange =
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

export interface MemoryStore {
  read(sessionId: string): Promise<MemorySnapshot>;
  commit(
    input: RecordBoundary & { sessionId: string; change: MemoryChange },
  ): Promise<MemorySnapshot>;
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
  change: MemoryChange,
  boundary: RecordBoundary,
): OmRecord | undefined {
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
  const logs = new Map<string, { records: OmRecord[]; state: Fold }>();
  return {
    read: async (sessionId) => (logs.get(sessionId)?.state ?? EMPTY).view,
    async commit({ sessionId, anchor, at, change }) {
      const log = logs.get(sessionId) ?? { records: [], state: EMPTY };
      if (
        (change.kind === "buffer" &&
          log.records.some((r) => r.kind === "chunk" && r.id === change.chunk.id)) ||
        (change.kind === "reflect" &&
          log.records.some((r) => r.kind === "reflection" && r.id === change.candidate.id))
      ) {
        return log.state.view;
      }
      const record = nextRecord(log.state.view, change, { anchor, at });
      if (record) {
        const next = fold(log.state, record);
        log.records.push(record);
        log.state = next;
        logs.set(sessionId, log);
      }
      return log.state.view;
    },
    records: (sessionId) => logs.get(sessionId)?.records.slice() ?? [],
  };
}
