import { randomUUID } from "node:crypto";
import type { SessionCompactionResult } from "@opencode/plugin/promise/session";
import { estimateTokenCount } from "tokenx";
import {
  type CompactionFallback,
  chooseKeep,
  OM_POINTER,
  planCompaction,
  retainedTailFits,
} from "./compaction.ts";
import {
  type ActivationProfile,
  type ActivationTrigger,
  activatableChunks,
  applyActivation,
  applyPrefixChange,
  type Backoff,
  type BackoffKind,
  BLOCKING_CONCURRENCY,
  BUFFER_WAIT_MS,
  type Chunk,
  computeStatus,
  continueRunStart,
  conversationTokens,
  decideProfileStep,
  decideReflection,
  decideRunStart,
  decideStep,
  exemptUnitIds,
  isBackedOff,
  OBSERVER_BATCH_TOKENS,
  observationBatches,
  omittedUnitIds,
  planBlocking,
  planProfileBlocking,
  protectedRequestId,
  type RunStart,
  recordFailure,
  recordSuccess,
  runAnchorId,
  type StepAction,
  safetyBudget,
  staleChunkIds,
  THRESHOLDS,
  type Unit,
} from "./engine/index.ts";
import { bindAliases, firstDeleted, matchingPreparation, type Row, seedFork } from "./history.ts";
import {
  type ContextHost,
  type ForkInfo,
  historyRow,
  historyRows,
  type ModelRef,
  type SessionID,
} from "./host.ts";
import { captureHostState, omittedGoalSource, renderHostState } from "./host-state.ts";
import { type Attempt, ChainError, type ModelText } from "./models.ts";
import type { Observed, ObserveInput } from "./observer.ts";
import {
  activeObservations,
  createProjection,
  renderObservations,
  type timeFormats,
} from "./projection.ts";
import type { RecallAccess, RecallSource } from "./recall.ts";
import type { HostStateSnapshot } from "./records.ts";
import type { Reflected, ReflectInput } from "./reflector.ts";
import type { OmStatus } from "./status.ts";
import {
  type AnchoredMemoryChange,
  type ChunkDraft,
  type IndexEntry,
  type MemorySnapshot,
  type MemoryStore,
  publicationChange,
  type ReflectionCandidate,
  reflectionIsLive,
  type SectionInputs,
  withPublication,
} from "./store.ts";
import { renderBoundedTranscript, renderTranscript } from "./transcript.ts";
import {
  type IndexedTranscript,
  indexTranscript,
  type RequestMessage,
  type RowFactIndex,
  refreshRowFacts,
  transcriptTape,
} from "./units.ts";
import { wrapInObservationGroup } from "./upstream/observation-groups.ts";

export interface ModelPort<Input, Output = ModelText> {
  available(): boolean;
  run(input: Input & { readonly signal: AbortSignal }): Promise<Output>;
}

type RewindSource = "history" | "event";
type Anchor = { readonly anchor?: string; readonly seen: readonly IndexEntry[] };
type ForkCounts = { readonly bound: number; readonly unbound: number; readonly copied: number };
type ForkSource = { readonly snapshot: MemorySnapshot; readonly rows: readonly Row[] };
export type FailureStage = "gate" | "context" | "compaction" | "revert" | "fork" | BackoffKind;

type SessionTrace =
  | { event: "prepare-start"; checkpoint?: string; reason: "manual" | "auto" | "background" }
  | {
      event: "prepared";
      id: string;
      keepID: string;
      checkpoint?: string;
      units: readonly { id: string; visibleId: string; covered: boolean; protected: boolean }[];
    }
  | { event: "published"; id: string; checkpoint: string; chunkIds: readonly string[] }
  | { event: "generate-raw"; reason: "fork" | "rewind" | "read-only" }
  | {
      event: "activation-policy";
      agent: string;
      threshold: number;
      pendingTokens: number;
      atWakeOnly: boolean;
      runStart: boolean;
      busy?: number;
      safetyBudget: number | null;
      actions: readonly StepAction["kind"][];
    }
  | ({ event: "generate-shaped"; at: number } & ModelRef);

export interface SessionDeps {
  readonly host: ContextHost;
  readonly store: MemoryStore;
  readonly clock: () => number;
  readonly time: ReturnType<typeof timeFormats>;
  /** B73: budget for retained skill text. Omitted uses the default, 0 turns retention off. */
  readonly skillTokens?: number;
  readonly observer?: ModelPort<ObserveInput, Observed>;
  readonly reflector?: ModelPort<ReflectInput, Reflected>;
  readonly fail: (
    sessionID: SessionID,
    stage: FailureStage,
    details?: { attempts?: readonly Attempt[]; reason?: CompactionFallback },
  ) => void;
  readonly served: (sessionID: SessionID, kind: BackoffKind, result: ModelText) => void;
  readonly succeeded: (sessionID: SessionID, stage: FailureStage) => void;
  readonly changed: (sessionID: SessionID, event?: string) => void;
  readonly rewound: (sessionID: SessionID, to: string, source: RewindSource) => void;
  readonly forked: (sessionID: SessionID, counts: ForkCounts) => void;
  readonly forkSource: (sessionID: SessionID) => Promise<ForkSource>;
  readonly traced: (sessionID: SessionID, entry: SessionTrace) => void;
}

type Work = { readonly epoch: number; readonly abort: AbortController };
type Preparing = { readonly abort: AbortController; checkpoint?: string | null };
type BufferWork = Work & {
  readonly kind: "buffer";
  readonly committed: Promise<void>;
  readonly settle: () => void;
};
type BlockWork = Work & { readonly kind: "block"; readonly tokens?: number };
type Idle = { readonly kind: "idle" };
type Slot = Idle | BufferWork | BlockWork;
type WorkKey = "observation" | "reflection";
type Candidate = Pick<ReflectionCandidate, "id" | "basis">;
type ModelOutcome<Output> =
  | { readonly ok: true; readonly text: Output }
  | { readonly ok: false; readonly attempts: readonly Attempt[] };
type ProfiledRequest = {
  readonly agent: string;
  readonly profile: ActivationProfile;
  readonly overhead: number;
};
type ReadOnlyProjection = {
  readonly memory: boolean;
  readonly messages: RequestMessage[];
};

const IDLE: Idle = { kind: "idle" };

function hostStateTokens(section?: SectionInputs): number {
  return section?.hostState ? estimateTokenCount(renderHostState(section.hostState)) : 0;
}

function latestUnits(
  tape: ReturnType<typeof transcriptTape>,
  facts: { visible: RowFactIndex; ordered: RowFactIndex },
  { aliases, index }: Pick<MemorySnapshot, "aliases" | "index">,
): Anchor {
  const seen: IndexEntry[] = [];
  let anchor: string | undefined;
  for (const { id, visibleId } of tape.heads.values()) {
    anchor = id;
    const fact = facts.visible.get(visibleId);
    if (!fact) continue;
    const { type, created } = historyRow(visibleId, fact);
    seen.push([id, type, created]);
  }
  if (!seen.some(([id]) => !index.pos.has(id))) return { anchor, seen: [] };
  const remaining = new Map(seen.map((entry) => [entry[0], entry]));
  const ordered: IndexEntry[] = [];
  for (const visibleId of facts.ordered.keys()) {
    const id = aliases.get(visibleId) ?? visibleId;
    const position = index.pos.get(id);
    const entry =
      remaining.get(id) ?? (position === undefined ? undefined : index.entries[position]);
    if (!entry) continue;
    ordered.push(entry);
    remaining.delete(id);
  }
  return { anchor, seen: remaining.size ? seen : ordered };
}

const isCopied = ({ id }: Pick<Row, "id">) => /^msg_[a-z0-9]{26}_\d+$/i.test(id);

class Lock {
  private tail?: Promise<void>;

  run<T>(work: () => Promise<T> | T): Promise<T> {
    const result = (this.tail ?? Promise.resolve()).then(work);
    const settled = () => {
      if (this.tail === tail) this.tail = undefined;
    };
    const tail = result.then(settled, settled);
    this.tail = tail;
    return result;
  }

  async drain(ms: number, late: () => void) {
    if (!this.tail) return;
    const alarm = setTimeout(late, ms);
    try {
      await this.tail;
    } finally {
      clearTimeout(alarm);
    }
  }
}

async function invoke<Input, Output extends ModelText>(
  port: ModelPort<Input, Output>,
  request: Input,
  signal: AbortSignal,
): Promise<ModelOutcome<Output>> {
  try {
    const text = await port.run({ ...request, signal });
    return { ok: true, text };
  } catch (error) {
    return { ok: false, attempts: error instanceof ChainError ? error.attempts : [] };
  }
}

async function waitFor(work: BufferWork | undefined, signal?: AbortSignal): Promise<void> {
  if (!work || signal?.aborted) return;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  try {
    await Promise.race([
      work.committed,
      new Promise<void>((resolve) => {
        stop = resolve;
        signal?.addEventListener("abort", stop, { once: true });
        timeout = setTimeout(resolve, BUFFER_WAIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
    if (stop) signal?.removeEventListener("abort", stop);
  }
}

function retire(slot: Slot): void {
  if (slot.kind === "idle") return;
  slot.abort.abort();
  if (slot.kind === "buffer") slot.settle();
}

function observationChunk(units: readonly Unit[]) {
  const unitIds = units.map((unit) => unit.id);
  const first = unitIds[0];
  const last = unitIds.at(-1);
  if (first === undefined || last === undefined) throw new Error("Empty observation batch");
  return {
    id: randomUUID(),
    unitIds,
    range: `${first}:${last}`,
    messageTokens: conversationTokens(units),
  };
}

function observerMemory(snapshot: MemorySnapshot, mode: ObserveInput["mode"]) {
  return {
    mode,
    active: snapshot.section ? activeObservations(snapshot.section) : "",
    ...(mode === "buffer"
      ? {
          buffered: snapshot.engine.buffered.map(({ observations, range, id }) =>
            wrapInObservationGroup(observations, range, id),
          ),
        }
      : { buffered: [] }),
  };
}

function forRecord<T extends ModelText>({ attempts: _attempts, ...text }: T): Omit<T, "attempts"> {
  return text;
}

export class Session {
  private readonly turns = new Lock();
  private readonly lock = new Lock();
  private readonly project: ReturnType<typeof createProjection>;
  private facts: RowFactIndex = new Map();
  private orderedRows: RowFactIndex = new Map();
  private readonly markers = new Map<string, string | undefined>();
  private readonly tokens = new Map<string, number>();
  private visibleIds = new Set<string>();
  private checkedAnchor?: string;
  private lastRunStart?: string;
  private lastExecution?: { busy: number; idle?: number };
  private profileModel?: { key: string; window?: number; ttl: number };
  activationThreshold = THRESHOLDS.messageTokens;
  private lastShapedGenerate?: ModelRef & { at: number };
  private boundary: Anchor = { seen: [] };
  private aliases?: MemorySnapshot["aliases"];
  private forkInfo?: ForkInfo | null;
  private lastTranscript?: Pick<RecallSource, "transcript" | "facts" | "access">;
  private compacted = false;
  private transcriptEpoch = 0;
  private disposed = false;
  private observation: Slot = IDLE;
  private waitingFor?: BufferWork;
  private reflection: Slot = IDLE;
  private preparing?: Preparing;
  private reflected?: ReflectionCandidate;
  private backoff: Backoff = {};
  private statusSnapshot?: MemorySnapshot;
  private counts?: Pick<OmStatus, "pendingTokens" | "unbufferedTokens">;
  private cacheTtlMs?: number;

  constructor(
    private readonly id: SessionID,
    private readonly deps: SessionDeps,
  ) {
    this.project = createProjection(deps.time.day);
  }

  shape(
    messages: readonly RequestMessage[],
    model: ModelRef,
    access?: RecallAccess,
    profile?: ProfiledRequest,
  ) {
    return this.turns.run(() => this.shapeTurn(messages, model, access, profile));
  }

  async shapeGenerate(messages: RequestMessage[], model: ModelRef): Promise<RequestMessage[]> {
    return (
      await this.readOnlyProjection(messages, model, { generate: true, requireMemory: false })
    ).messages;
  }

  shapeDisabled(
    messages: RequestMessage[],
    model: ModelRef,
    primary?: { readonly access?: RecallAccess },
  ): Promise<ReadOnlyProjection> {
    return primary
      ? this.turns.run(() =>
          this.readOnlyProjection(messages, model, {
            generate: false,
            requireMemory: true,
            primary,
          }),
        )
      : this.readOnlyProjection(messages, model, { generate: false, requireMemory: true });
  }

  private readOnlyProjection(
    messages: RequestMessage[],
    model: ModelRef,
    options: {
      readonly generate: boolean;
      readonly requireMemory: boolean;
      readonly primary?: { readonly access?: RecallAccess };
    },
  ): Promise<ReadOnlyProjection> {
    return this.lock.run(async () => {
      if (this.disposed) return { memory: false, messages };
      const directed = messages.some((m) => m.role !== "system" && m.role !== "tool" && m.id);
      if (!options.requireMemory && !directed) return { memory: false, messages };
      if (!options.generate) this.invalidateHistoryWork();
      let snapshot: MemorySnapshot;
      let aliases: MemorySnapshot["aliases"];
      let tape: ReturnType<typeof transcriptTape>;
      let facts: RowFactIndex;
      let ordered: RowFactIndex;
      if (options.primary) {
        const initial = await this.deps.store.inspect(this.id);
        if (this.disposed) return { memory: false, messages };
        if (
          !initial.section &&
          !initial.preparation &&
          initial.nextSeq === 0 &&
          !initial.lastAnchor
        )
          return { memory: false, messages };
        const loadRows = this.rowsLoader();
        const reconciled = await this.reconcileTurn(messages, loadRows);
        if (!reconciled) return { memory: false, messages };
        aliases = reconciled.aliases;
        snapshot = { ...reconciled.snapshot, aliases };
        tape = reconciled.tape;
        facts = this.facts;
        ordered = await loadRows();
        if (this.disposed) return { memory: false, messages };
      } else {
        snapshot = await this.deps.store.inspect(this.id);
        const initialMemory = snapshot.section !== undefined;
        if (!directed) return { memory: initialMemory, messages };
        if (
          options.requireMemory &&
          !initialMemory &&
          !snapshot.preparation &&
          snapshot.nextSeq === 0 &&
          !snapshot.lastAnchor
        )
          return { memory: false, messages };
        const raw = (reason: "fork" | "rewind" | "read-only") => {
          if (options.generate) this.deps.traced(this.id, { event: "generate-raw", reason });
          return messages;
        };
        if (snapshot.readOnly) return { memory: initialMemory, messages: raw("read-only") };
        if (
          !snapshot.nextSeq &&
          (this.forkInfo === undefined ? await this.deps.host.forkOf(this.id) : this.forkInfo)
        )
          return { memory: initialMemory, messages: raw("fork") };
        facts = await this.deps.host.rows(this.id);
        if (this.disposed) return { memory: initialMemory, messages };
        ordered = facts;
        const rows = historyRows(facts);
        aliases = snapshot.ancestry.length
          ? bindAliases(snapshot.index, snapshot.aliases, rows, isCopied)
          : snapshot.aliases;
        if (firstDeleted(snapshot, rows, aliases))
          return { memory: initialMemory, messages: raw("rewind") };
        snapshot = { ...snapshot, aliases };
        tape = transcriptTape(messages, aliases);
      }
      if (this.disposed) return { memory: false, messages };
      const transcript = indexTranscript(tape, facts, this.deps.time.timestamp, this.markers, {
        observedUnitIds: snapshot.engine.observedUnitIds,
        memo: new Map(this.tokens),
      });
      if (options.primary) {
        const firstFact = this.orderedRows.values().next().value;
        this.compacted = firstFact?.kind === "injected" && firstFact.type === "compaction";
        this.lastTranscript = { transcript, facts, access: options.primary.access };
      }
      const at = this.deps.clock();
      const effective = this.effectiveOffSnapshot(snapshot, ordered, {
        units: transcript.units,
        firstVisibleId: transcript.units[0]?.visibleId,
        at,
      });
      const memory = effective.section !== undefined;
      if (options.requireMemory && !memory) return { memory: false, messages };
      const { messages: shaped } = this.project(transcript, effective);
      if (options.generate) {
        this.lastShapedGenerate = { at, providerID: model.providerID, id: model.id };
        this.deps.traced(this.id, { event: "generate-shaped", ...this.lastShapedGenerate });
      }
      return { memory, messages: shaped };
    });
  }

  private effectiveOffSnapshot(
    snapshot: MemorySnapshot,
    facts: RowFactIndex,
    options?: {
      readonly units?: Parameters<typeof withPublication>[2];
      readonly firstVisibleId?: string;
      readonly at?: number;
    },
  ): MemorySnapshot {
    if (snapshot.readOnly) return snapshot;
    const rows = historyRows(facts);
    const match = matchingPreparation(snapshot, rows);
    const first = rows[0];
    if (!match || !first) return snapshot;
    if (options && options.firstVisibleId !== first.id) return snapshot;
    return withPublication(snapshot, match, options?.units ?? [], options?.at ?? this.deps.clock());
  }

  private rowsLoader() {
    let rows: Promise<RowFactIndex> | undefined;
    return () =>
      (rows ??= this.deps.host.rows(this.id).then((facts) => {
        this.orderedRows = facts;
        const first = facts.values().next().value;
        this.compacted = first?.kind === "injected" && first.type === "compaction";
        return facts;
      }));
  }

  private async reconcileTurn(
    messages: readonly RequestMessage[],
    loadRows: () => Promise<RowFactIndex>,
  ): Promise<
    | {
        readonly snapshot: MemorySnapshot;
        readonly aliases: MemorySnapshot["aliases"];
        readonly tape: ReturnType<typeof transcriptTape>;
        readonly boundary: Anchor;
      }
    | undefined
  > {
    let snapshot = await this.bootstrapFork(await this.readLatest(), loadRows);
    if (this.disposed) return;
    if (snapshot.readOnly) {
      this.setStatus(snapshot);
      return;
    }
    let aliases = this.aliases ?? snapshot.aliases;
    let tape = transcriptTape(messages, aliases);
    const visibleIds = new Set([...tape.heads.values()].map(({ visibleId }) => visibleId));
    let shrank = false;
    for (const id of this.visibleIds) {
      if (visibleIds.has(id)) continue;
      this.tokens.delete(aliases.get(id) ?? id);
      shrank = true;
    }
    if (shrank) this.invalidateTranscriptWork();
    const unchanged = !shrank && visibleIds.size === this.visibleIds.size;
    let to: string | undefined;
    if (
      (snapshot.lastAnchor &&
        !tape.heads.has(snapshot.lastAnchor) &&
        (!unchanged || this.checkedAnchor !== snapshot.lastAnchor)) ||
      (snapshot.ancestry.length > 0 &&
        !unchanged &&
        [...visibleIds].some((id) => !aliases.has(id) && isCopied({ id })))
    ) {
      const history = historyRows(await loadRows());
      const bound = this.bindForkRows(snapshot, history);
      if (bound !== aliases) tape = transcriptTape(messages, bound);
      aliases = bound;
      to = firstDeleted(snapshot, history, aliases);
    }
    if (to === undefined && shrank && this.hasDeletedVisibleRows(await loadRows(), visibleIds))
      this.invalidateReflectionWork();
    this.facts = await refreshRowFacts(tape, this.facts, loadRows);
    const boundary = latestUnits(
      tape,
      { visible: this.facts, ordered: this.orderedRows },
      { aliases, index: snapshot.index },
    );
    if (to !== undefined && !this.disposed) snapshot = await this.rewind(to, "history", boundary);
    this.checkedAnchor = snapshot.lastAnchor;
    this.visibleIds = visibleIds;
    if (this.disposed) return;
    return { snapshot, aliases, tape, boundary };
  }

  fork() {
    return this.turns.run(() =>
      this.lock.run(async () => {
        if (this.disposed) return;
        await this.bootstrapFork(await this.readLatest(), () => this.deps.host.rows(this.id));
      }),
    );
  }

  readForFork(): Promise<ForkSource> {
    return this.lock.run(async () => {
      const facts = await this.deps.host.rows(this.id);
      const snapshot = await this.bootstrapFork(await this.readLatest(), async () => facts);
      const rows = historyRows(facts);
      return { rows, snapshot: { ...snapshot, aliases: this.bindForkRows(snapshot, rows) } };
    });
  }

  private async bootstrapFork(snapshot: MemorySnapshot, loadRows: () => Promise<RowFactIndex>) {
    if (snapshot.nextSeq || snapshot.readOnly || this.disposed) return snapshot;
    if (this.forkInfo === undefined) this.forkInfo = (await this.deps.host.forkOf(this.id)) ?? null;
    if (!this.forkInfo || this.disposed) return snapshot;
    const { source, boundary } = this.forkInfo;
    const parent = await this.deps.forkSource(source);
    if (parent.snapshot.readOnly || this.disposed) return snapshot;
    const forkRows = historyRows(await loadRows()).filter(isCopied);
    if (this.disposed) return snapshot;
    const seed = seedFork(
      parent.snapshot,
      source,
      boundary,
      forkRows,
      parent.rows.find(({ id }) => id === boundary.messageID),
    );
    const saved = await this.save({
      sessionId: this.id,
      at: this.deps.clock(),
      ...seed,
    });
    this.deps.forked(this.id, {
      bound: seed.change.aliases.length,
      unbound: seed.seen.length - seed.change.aliases.length,
      copied: seed.change.records.length,
    });
    return saved;
  }

  private bindForkRows(snapshot: MemorySnapshot, rows: readonly Row[]): MemorySnapshot["aliases"] {
    const known = this.aliases ?? snapshot.aliases;
    if (!snapshot.ancestry.length) return known;
    const bound = bindAliases(snapshot.index, known, rows, isCopied);
    if (bound.size === known.size) return known;
    this.aliases = bound;
    return bound;
  }

  private async shapeTurn(
    messages: readonly RequestMessage[],
    model: ModelRef,
    access?: RecallAccess,
    profiled?: ProfiledRequest,
  ) {
    const prepared = await this.lock.run(async () => {
      if (this.disposed) return;
      const loadRows = this.rowsLoader();
      const reconciled = await this.reconcileTurn(messages, loadRows);
      if (!reconciled) return;
      const { aliases, tape, boundary } = reconciled;
      const transcript = indexTranscript(tape, this.facts, this.deps.time.timestamp, this.markers, {
        observedUnitIds: reconciled.snapshot.engine.observedUnitIds,
        rawPins: profiled ? reconciled.snapshot.engine.exemptUnitIds : undefined,
        memo: this.tokens,
      });
      const snapshot = await this.publishIfCheckpointed(
        { ...reconciled.snapshot, aliases },
        transcript,
        boundary,
        loadRows,
      );
      let { engine } = snapshot;
      this.boundary = boundary;
      const anchor = runAnchorId(transcript.units);
      const newAnchor = anchor !== undefined && anchor !== this.lastRunStart;
      const now = this.deps.clock();
      const generate = this.lastShapedGenerate;
      const assistantAt = transcript.lastAssistant?.createdAt;
      const lastActivityAt =
        generate?.providerID === model.providerID && generate.id === model.id
          ? Math.max(assistantAt ?? 0, generate.at)
          : assistantAt;
      let execution: Awaited<ReturnType<ContextHost["executionTime"]>> | undefined;
      let runStart = newAnchor;
      let budget = Infinity;
      this.activationThreshold = profiled?.profile.pendingTokens ?? THRESHOLDS.messageTokens;
      if (profiled) {
        const modelKey = JSON.stringify(model);
        const [limits, time] = await Promise.all([
          this.profileModel?.key === modelKey
            ? this.profileModel
            : this.deps.host.activationModel(model).catch(() => undefined),
          profiled.profile.atWakeOnly && anchor
            ? this.deps.host.executionTime(this.id).catch(() => undefined)
            : undefined,
        ]);
        this.profileModel = limits && { key: modelKey, ...limits };
        budget = safetyBudget(limits?.window, profiled.overhead, profiled.profile.midTurnTokens);
        execution = time;
        if (profiled.profile.atWakeOnly) {
          const busy = time?.busy;
          runStart =
            busy !== undefined &&
            busy > (time?.idle ?? 0) &&
            (busy !== this.lastExecution?.busy || time?.idle !== this.lastExecution.idle) &&
            (assistantAt === undefined || assistantAt < busy);
          if (runStart && busy !== undefined) this.lastExecution = { busy, idle: time?.idle };
        }
      } else {
        this.profileModel = undefined;
      }
      if (runStart)
        this.cacheTtlMs =
          lastActivityAt === undefined
            ? undefined
            : profiled
              ? this.profileModel?.ttl
              : await this.deps.host.cacheTtlMs(model);
      const chunkIds = staleChunkIds(engine, new Set(tape.heads.keys()));
      if (chunkIds.length > 0) {
        ({ engine } = await this.save({
          sessionId: this.id,
          ...boundary,
          at: now,
          change: { kind: "discard", chunkIds },
        }));
      }
      const timing: RunStart | undefined = runStart
        ? {
            now,
            provider: model.providerID,
            lastProvider: transcript.lastAssistant?.provider,
            lastActivityAt,
            cacheTtlMs: this.cacheTtlMs,
          }
        : undefined;
      const actions = !boundary.anchor
        ? []
        : profiled
          ? decideProfileStep(
              transcript.units,
              engine,
              this.gates(now),
              profiled.profile,
              timing,
              budget,
              hostStateTokens(snapshot.section),
            )
          : timing
            ? decideRunStart(transcript.units, engine, timing)
            : decideStep(transcript.units, engine, this.gates(now));
      if (profiled)
        this.deps.traced(this.id, {
          event: "activation-policy",
          agent: profiled.agent,
          threshold: this.activationThreshold,
          pendingTokens: computeStatus(transcript.units, engine).pendingTokens,
          atWakeOnly: profiled.profile.atWakeOnly,
          runStart,
          busy: execution?.busy,
          safetyBudget: Number.isFinite(budget) ? budget : null,
          actions: actions.map(({ kind }) => kind),
        });
      return {
        transcript,
        actions,
        runStart: runStart && !profiled,
        anchor: newAnchor ? anchor : undefined,
      };
    });

    if (!prepared) return { messages: messages.slice(), markEmitted: () => {} };
    const { transcript, actions, runStart, anchor: runAnchor } = prepared;
    await this.perform(actions, transcript);
    if (runStart) {
      const next = await this.lock.run(async () =>
        continueRunStart(
          transcript.units,
          (await this.deps.store.read(this.id)).engine,
          this.gates(this.deps.clock()),
        ),
      );
      await this.perform(next, transcript);
    }
    return this.lock.run(async () => {
      if (runAnchor !== undefined) this.lastRunStart = runAnchor;
      let snapshot = await this.deps.store.read(this.id);
      const now = this.deps.clock();
      const day = this.deps.time.day;
      const { anchor, seen } = this.boundary;
      if (
        snapshot.section &&
        day.format(now) > day.format(snapshot.section.at) &&
        anchor &&
        (snapshot.index.pos.has(anchor) || seen.some(([id]) => id === anchor)) &&
        !this.disposed
      ) {
        const hostState = await this.captureState(
          transcript,
          omittedUnitIds(snapshot.engine),
          snapshot.section.hostState,
        );
        snapshot = await this.commit({ kind: "day", hostState });
      }
      const output = this.project(transcript, snapshot);
      if (!this.disposed) {
        this.lastTranscript = { transcript, facts: this.facts, access };
        this.setStatus(snapshot);
      }
      return {
        messages: output.messages,
        markEmitted: () => {
          for (const [id, marker] of output.emitted) {
            if (!this.markers.has(id)) this.markers.set(id, marker);
          }
        },
      };
    });
  }

  private async captureState(
    { entries }: IndexedTranscript,
    omitted: ReadonlySet<string>,
    previous?: HostStateSnapshot,
    flattened = false,
  ) {
    const goal =
      previous?.goal !== undefined || omittedGoalSource(entries, omitted)
        ? await this.deps.host.activeGoal(this.id).catch(() => undefined)
        : undefined;
    return captureHostState(entries, omitted, this.deps.clock(), goal, previous, {
      tokens: this.deps.skillTokens,
      flattened,
    });
  }

  private async publishIfCheckpointed(
    snapshot: MemorySnapshot,
    transcript: IndexedTranscript,
    boundary: Anchor,
    loadRows: () => Promise<RowFactIndex>,
  ) {
    const { preparation } = snapshot;
    if (
      !preparation ||
      preparation.published ||
      transcript.units[0]?.id === preparation.base ||
      this.disposed
    )
      return snapshot;
    const rows = historyRows(await loadRows());
    const match = matchingPreparation(snapshot, rows);
    const checkpoint = rows[0];
    if (!match || !checkpoint || transcript.units[0]?.visibleId !== checkpoint.id || this.disposed)
      return snapshot;
    const saved = await this.commit(publicationChange(match, transcript.units), {
      ...boundary,
      anchor: snapshot.aliases.get(checkpoint.id) ?? checkpoint.id,
    });
    if (saved.preparation?.published)
      this.deps.traced(this.id, {
        event: "published",
        id: match.id,
        checkpoint: checkpoint.id,
        chunkIds: match.chunkIds,
      });
    return saved;
  }

  dispose(): void {
    this.disposed = true;
    this.preparing?.abort.abort();
    this.invalidateHistoryWork();
  }

  drain() {
    return this.lock.drain(5_000, () => {
      process.stderr.write("[opencode-om] waiting for an admitted storage write\n");
    });
  }

  onRevert(messageID: string) {
    return this.turns.run(() =>
      this.lock.run(async () => {
        if (this.disposed) return;
        const snapshot = await this.readLatest();
        if (!snapshot.nextSeq || snapshot.readOnly) return;
        const eventId = (this.aliases ?? snapshot.aliases).get(messageID) ?? messageID;
        if (!snapshot.index.pos.has(eventId) && !this.visibleIds.has(messageID)) return;
        const rows = historyRows(await this.deps.host.rows(this.id));
        if (this.disposed || rows.some(({ id }) => id === messageID)) return;
        const to = firstDeleted(snapshot, rows, this.bindForkRows(snapshot, rows));
        const cut = to === undefined ? undefined : snapshot.index.pos.get(to);
        if (
          to !== undefined &&
          cut !== undefined &&
          snapshot.live.some(
            ({ anchor }) => anchor && (snapshot.index.pos.get(anchor) ?? -1) >= cut,
          )
        ) {
          await this.rewind(to, "event", { seen: [] });
        } else if (this.visibleIds.has(messageID)) {
          this.resetHistoryWork();
        }
      }),
    );
  }

  private async reconcileCompaction(
    messages: readonly RequestMessage[],
    snapshot: MemorySnapshot,
    facts: RowFactIndex,
    rows: readonly Row[],
    running?: Row,
  ) {
    const aliases = this.bindForkRows(snapshot, rows);
    const tape = transcriptTape(messages, aliases);
    const to = firstDeleted(snapshot, rows, aliases);
    if (to !== undefined) {
      snapshot = await this.rewind(to, "history", { seen: [] });
    } else if (this.hasDeletedVisibleRows(facts)) {
      this.invalidateHistoryWork();
    } else if (
      [...this.visibleIds].some(
        (id) => !facts.has(id) || (running && !tape.heads.has(aliases.get(id) ?? id)),
      )
    ) {
      this.invalidateTranscriptWork();
    }
    return { snapshot, aliases, tape };
  }

  reconcileDisabledCompaction(messages: readonly RequestMessage[]): Promise<void> {
    return this.turns.run(() =>
      this.lock.run(async () => {
        if (this.disposed) return;
        this.invalidateHistoryWork();
        const facts = await this.deps.host.rows(this.id);
        const rows = historyRows(facts);
        const running = rows.findLast(({ checkpoint }) => checkpoint?.status === "running");
        const snapshot = await this.bootstrapFork(await this.readLatest(), async () => facts);
        if (snapshot.readOnly || this.disposed) {
          if (!this.disposed && snapshot.readOnly) this.setStatus(snapshot);
          return;
        }
        await this.reconcileCompaction(messages, snapshot, facts, rows, running);
      }),
    );
  }

  prepareCompaction(
    messages: readonly RequestMessage[],
    model: ModelRef,
    hasResult: boolean,
  ): Promise<SessionCompactionResult | undefined> {
    return this.turns.run(async () => {
      if (this.disposed) return;
      const work: Preparing = { abort: new AbortController() };
      this.preparing = work;
      this.deps.changed(this.id);
      const { signal } = work.abort;
      try {
        const input = await this.lock.run(async () => {
          const loadRows = () => this.deps.host.rows(this.id);
          const facts = await loadRows();
          const rows = historyRows(facts);
          const running = rows.findLast(({ checkpoint }) => checkpoint?.status === "running");
          work.checkpoint = running?.id ?? null;
          const initial = await this.bootstrapFork(await this.readLatest(), async () => facts);
          if (initial.readOnly || signal.aborted) {
            if (!this.disposed && initial.readOnly) this.setStatus(initial);
            return;
          }
          const { snapshot, aliases, tape } = await this.reconcileCompaction(
            messages,
            initial,
            facts,
            rows,
            running,
          );
          if (hasResult || signal.aborted) return;
          const latest = rows.findLast(({ checkpoint }) => checkpoint?.status === "completed");
          if (latest?.checkpoint?.status === "completed" && latest.checkpoint.native) {
            this.deps.fail(this.id, "compaction", { reason: "native-checkpoint" });
            return;
          }
          const reason =
            running?.checkpoint?.status === "running" ? running.checkpoint.reason : "background";
          this.deps.traced(this.id, { event: "prepare-start", reason, checkpoint: running?.id });
          const boundary = latestUnits(
            tape,
            { visible: facts, ordered: facts },
            { ...snapshot, aliases },
          );
          return {
            facts,
            rows,
            aliases,
            tape,
            boundary,
            running,
            epoch: this.transcriptEpoch,
            pending: running && this.observation.kind === "buffer" ? this.observation : undefined,
          };
        });
        if (!input) return;
        await waitFor(input.pending, signal);
        if (input.pending) {
          await this.lock.run(() => {
            if (!signal.aborted && this.observation === input.pending) this.retire("observation");
          });
        }
        if (signal.aborted) return;
        const port = input.running ? this.deps.observer : undefined;
        const windowTokens = await this.deps.host.inputWindow(model, this.id);
        const plan = await this.lock.run(async () => {
          const snapshot = await this.readLatest();
          if (signal.aborted || snapshot.readOnly || input.epoch !== this.transcriptEpoch) return;
          const transcript = indexTranscript(
            input.tape,
            input.facts,
            this.deps.time.timestamp,
            this.markers,
            {
              observedUnitIds: new Set(),
              memo: new Map(),
            },
          );
          const canObserve = port?.available() ?? false;
          const { units } = transcript;
          const unretainable = new Set(
            input.rows
              .filter(({ checkpoint }) => checkpoint?.status === "completed")
              .map(({ id }) => input.aliases.get(id) ?? id)
              .filter((id) => transcript.unitsById.has(id)),
          );
          const { batches, activate, cap } = planCompaction(units, snapshot.engine, {
            canObserve,
            background: !input.running,
            windowTokens,
            unretainable,
          });
          if (input.running && !canObserve) {
            const ready = applyActivation(snapshot.engine, activate, snapshot.engine.exemptUnitIds);
            if (computeStatus(units, ready).mustBlock) {
              this.deps.fail(this.id, "compaction");
              return;
            }
          }
          const prior = matchingPreparation({ ...snapshot, aliases: input.aliases }, input.rows);
          return { snapshot, transcript, batches, activate, prior, unretainable, cap };
        });
        if (!plan) return;
        const chunks: ChunkDraft[] = [];
        if (port && plan.batches.length) {
          const priorTitle = await this.title();
          const memory = observerMemory(plan.snapshot, "block");
          for (let i = 0; i < plan.batches.length; i += BLOCKING_CONCURRENCY) {
            if (signal.aborted) return;
            const results = await Promise.all(
              plan.batches.slice(i, i + BLOCKING_CONCURRENCY).map(async (units) => ({
                chunk: observationChunk(units),
                outcome: await invoke(
                  port,
                  {
                    ...memory,
                    priorTitle,
                    transcript: renderTranscript(
                      plan.transcript,
                      units,
                      input.facts,
                      this.deps.time.zone,
                    ),
                  },
                  signal,
                ),
              })),
            );
            if (signal.aborted) return;
            for (const { chunk, outcome } of results) {
              if (!outcome.ok) {
                this.modelFailed("block", outcome.attempts);
                return;
              }
              chunks.push({ ...forRecord(outcome.text), ...chunk });
              this.modelServed("block", outcome.text);
            }
          }
        }
        return await this.lock.run(async () => {
          const { anchor, seen } = input.boundary;
          if (!anchor || signal.aborted || input.epoch !== this.transcriptEpoch) return;
          const { units } = plan.transcript;
          const prospective = [...plan.activate, ...chunks];
          const covered = new Set([
            ...plan.snapshot.engine.observedUnitIds,
            ...prospective.flatMap(({ unitIds }) => unitIds),
          ]);
          if ([...plan.unretainable].some((id) => !covered.has(id))) {
            this.deps.fail(this.id, "compaction");
            return;
          }
          const keep = chooseKeep(units, covered);
          if (!keep || !input.facts.has(keep.visibleId)) return;
          const tail = units.slice(units.indexOf(keep));
          if (!retainedTailFits(tail, plan.cap)) {
            this.deps.fail(this.id, "compaction", { reason: "retained-tail-over-cap" });
            return;
          }
          if (work.checkpoint && chunks.length) {
            const fact = (await this.deps.host.rows(this.id)).get(work.checkpoint);
            if (
              fact?.kind !== "injected" ||
              fact.type !== "compaction" ||
              fact.checkpoint?.status !== "running"
            )
              return;
          }
          for (const chunk of chunks) {
            if (signal.aborted) return;
            await this.commit({ kind: "buffer", chunk }, { anchor, seen });
          }
          if (signal.aborted) return;
          const id = randomUUID();
          const indexed: IndexEntry[] = input.running
            ? [[input.running.id, input.running.type, input.running.created]]
            : [];
          const first = input.rows[0]?.id;
          const kept = tail.flatMap(({ id, visibleId }) => {
            const fact = input.facts.get(visibleId);
            if (!fact) return [];
            const { type, created } = historyRow(visibleId, fact);
            return [[id, type, created] satisfies IndexEntry];
          });
          const dropped = new Set(units.slice(0, units.indexOf(keep)).map(({ id }) => id));
          const previousState = plan.prior
            ? plan.prior.hostState
            : plan.snapshot.section?.hostState;
          const hostState = await this.captureState(plan.transcript, dropped, previousState, true);
          if (signal.aborted) return;
          await this.commit(
            {
              kind: "prepare",
              id,
              keep: keep.id,
              keepID: keep.visibleId,
              chunkIds: [
                ...new Set([...(plan.prior?.chunkIds ?? []), ...prospective.map(({ id }) => id)]),
              ],
              checkpoint: input.running?.id,
              base: first && (input.aliases.get(first) ?? first),
              mode: "text",
              kept,
              hostState,
            },
            { anchor, seen: [...seen, ...indexed] },
          );
          if (signal.aborted) return;
          this.deps.succeeded(this.id, "compaction");
          const protectedId = protectedRequestId(units);
          this.deps.traced(this.id, {
            event: "prepared",
            id,
            keepID: keep.visibleId,
            checkpoint: input.running?.id,
            units: units.map(({ id, visibleId }) => ({
              id,
              visibleId,
              covered: covered.has(id),
              protected: id === protectedId,
            })),
          });
          return { summary: OM_POINTER, metadata: { keepID: keep.visibleId, omPreparation: id } };
        });
      } finally {
        this.preparing = undefined;
        this.deps.changed(this.id);
      }
    });
  }

  async abortCompaction(inputID?: string) {
    const work = this.preparing;
    if (!work || work.checkpoint === null) return;
    if (inputID !== undefined && work.checkpoint !== undefined) {
      if (work.checkpoint === inputID) work.abort.abort();
      return;
    }
    const rows = historyRows(await this.deps.host.rows(this.id));
    const row = work.checkpoint
      ? rows.find(({ id }) => id === work.checkpoint)
      : rows.findLast(({ checkpoint }) => checkpoint !== undefined);
    if (row?.checkpoint?.status === "failed" && (inputID === undefined || inputID === row.id))
      work.abort.abort();
  }

  async statusFacts(off = false) {
    const { engine, readOnly } = off ? await this.offSnapshot() : await this.readStatusSnapshot();
    const observation = this.observation;
    const work: OmStatus["work"] = {
      ...(observation.kind !== "idle" && {
        observing: this.waitingFor === observation ? "wait" : observation.kind,
      }),
      ...(observation.kind === "block" &&
        observation.tokens !== undefined && {
          observingTokens: observation.tokens,
        }),
      ...(this.reflection.kind !== "idle" && { reflecting: this.reflection.kind }),
      compacting: this.preparing !== undefined,
    };
    return {
      pendingTokens: this.counts?.pendingTokens ?? null,
      unbufferedTokens: this.counts?.unbufferedTokens ?? null,
      bufferedChunks: engine.buffered.length,
      memoryTokens: engine.observationTokens,
      readOnly,
      work,
      backoff: this.backoff,
      ...(this.cacheTtlMs !== undefined && { cacheTtlMs: this.cacheTtlMs }),
    };
  }

  private async offSnapshot() {
    const snapshot = await this.readStatusSnapshot();
    if (snapshot.section === undefined && !snapshot.preparation) return snapshot;
    const facts = await this.deps.host.rows(this.id);
    return this.effectiveOffSnapshot(snapshot, facts);
  }

  async hasPublishedMemory() {
    return (await this.offSnapshot()).section !== undefined;
  }

  async observations(off = false) {
    const { engine, section } = off ? await this.offSnapshot() : await this.readStatusSnapshot();
    return {
      text: section
        ? renderObservations(section, { iso: this.deps.time.day.format(section.at) })
        : "",
      tokens: engine.observationTokens,
    };
  }

  invalidateStatus() {
    this.statusSnapshot = undefined;
    this.counts = undefined;
  }

  invalidateModelLimits() {
    this.profileModel = undefined;
  }

  private async readStatusSnapshot() {
    if (this.statusSnapshot) return this.statusSnapshot;
    const snapshot = await this.deps.store.inspect(this.id);
    this.statusSnapshot ??= snapshot;
    return this.statusSnapshot;
  }

  private setStatus(snapshot: MemorySnapshot, event?: string) {
    this.statusSnapshot = snapshot;
    this.counts = undefined;
    const units = this.lastTranscript?.transcript?.units;
    if (units && !snapshot.readOnly) {
      const { pendingTokens, unbufferedTokens } = computeStatus(units, snapshot.engine);
      this.counts = { pendingTokens, unbufferedTokens };
    }
    this.deps.changed(this.id, event);
  }

  recallSource(): Promise<RecallSource> {
    return this.lock.run(async () => {
      const snapshot = await this.deps.store.read(this.id);
      return {
        facts: this.facts,
        ...this.lastTranscript,
        snapshot: { ...snapshot, aliases: this.aliases ?? snapshot.aliases },
        sessionID: this.id,
        zone: this.deps.time.zone,
        compacted: this.compacted,
      };
    });
  }

  private invalidateTranscriptWork(): void {
    this.transcriptEpoch++;
    this.retire("observation");
  }

  private invalidateReflectionWork(): void {
    this.reflected = undefined;
    this.retire("reflection");
  }

  private invalidateHistoryWork(): void {
    this.invalidateTranscriptWork();
    this.invalidateReflectionWork();
  }

  private hasDeletedVisibleRows(rows: RowFactIndex, stillVisible?: ReadonlySet<string>): boolean {
    const first = rows.entries().next().value;
    const fact = first?.[1];
    const checkpoint =
      fact?.kind === "injected" &&
      fact.type === "compaction" &&
      (!fact.checkpoint || fact.checkpoint.status === "completed")
        ? first
        : undefined;
    const visibleCheckpoint =
      checkpoint && this.visibleIds.has(checkpoint[0]) ? checkpoint[0] : undefined;
    let hiddenPrefix = visibleCheckpoint !== undefined;
    for (const id of this.visibleIds) {
      if (id === visibleCheckpoint) hiddenPrefix = false;
      if (hiddenPrefix || rows.has(id) || stillVisible?.has(id)) continue;
      const prior = this.facts.get(id);
      if (prior && (!checkpoint || visibleCheckpoint || prior.createdAt > checkpoint[1].createdAt))
        return true;
    }
    return false;
  }

  private resetHistoryWork() {
    this.invalidateHistoryWork();
    this.boundary = { seen: [] };
    this.lastRunStart = undefined;
    this.lastShapedGenerate = undefined;
    this.checkedAnchor = undefined;
    this.lastTranscript = undefined;
    this.counts = undefined;
  }

  private readonly onStoreReload = () => {
    this.resetHistoryWork();
    this.invalidateStatus();
    this.aliases = undefined;
    this.facts = new Map();
    this.orderedRows = new Map();
  };

  private readLatest() {
    return this.deps.store.refresh(this.id, this.onStoreReload);
  }

  private async save(input: Parameters<MemoryStore["commit"]>[0]) {
    const snapshot = await this.deps.store.commit(input, this.onStoreReload);
    if (!this.disposed) this.setStatus(snapshot, input.change.kind);
    return snapshot;
  }

  private async rewind(to: string, source: RewindSource, boundary: Anchor) {
    this.resetHistoryWork();
    const snapshot = await this.save({
      sessionId: this.id,
      at: this.deps.clock(),
      ...boundary,
      change: { kind: "rewind", to, source },
    });
    this.deps.rewound(this.id, to, source);
    return snapshot;
  }

  private gates(now: number) {
    return {
      canObserve: this.deps.observer?.available() ?? false,
      bufferInFlight: this.observation.kind !== "idle",
      bufferBackedOff: isBackedOff(this.backoff, "buffer", now),
      blockBackedOff: isBackedOff(this.backoff, "block", now),
    };
  }

  private async perform(actions: readonly StepAction[], transcript: IndexedTranscript) {
    for (const action of actions) {
      if (this.disposed) return;
      switch (action.kind) {
        case "activate":
          await this.lock.run(() => this.activate(action.chunks, action.trigger, transcript));
          break;
        case "buffer":
          await this.lock.run(() => this.startBuffer(action.units, transcript, action.bounded));
          break;
        case "block":
          await this.block(transcript, action.budget);
          break;
        case "reflect":
          await this.reflect(transcript, action.publish);
          break;
      }
    }
  }

  private commit(change: AnchoredMemoryChange, { anchor, seen } = this.boundary) {
    if (!anchor) throw new Error("No visible unit for a memory record");
    if (this.disposed) throw new Error("OM session is disposed");
    return this.save({
      sessionId: this.id,
      anchor,
      seen,
      at: this.deps.clock(),
      change,
    });
  }

  private async activate(
    chunks: readonly Chunk[],
    trigger: ActivationTrigger,
    transcript: IndexedTranscript,
  ) {
    if (chunks.length === 0 || this.disposed) return;
    const { units } = transcript;
    const { engine, section } = await this.deps.store.read(this.id);
    const hostState = await this.captureState(
      transcript,
      omittedUnitIds(applyActivation(engine, chunks, exemptUnitIds(units))),
      section?.hostState,
    );
    return this.commit({
      kind: "activate",
      chunkIds: chunks.map((chunk) => chunk.id),
      trigger,
      visibleUnits: units,
      hostState,
    });
  }

  private isCurrent(key: WorkKey, work: Work): boolean {
    return (
      !this.disposed &&
      this[key] === work &&
      (key === "reflection" || work.epoch === this.transcriptEpoch)
    );
  }

  private reserveBlock(tokens?: number): BlockWork {
    return { kind: "block", epoch: this.transcriptEpoch, abort: new AbortController(), tokens };
  }

  private setSlot(key: WorkKey, slot: Slot): void {
    if (this[key] === slot) return;
    this[key] = slot;
    this.deps.changed(this.id);
  }

  private retire(key: WorkKey): void {
    const work = this[key];
    this.setSlot(key, IDLE);
    retire(work);
  }

  private detach<Input, Output extends ModelText>(
    kind: "buffer" | "reflect",
    port: ModelPort<Input, Output>,
    prepare: () => Input | Promise<Input>,
    accept: (text: Omit<Output, "attempts">) => Promise<unknown> | undefined,
    continued?: () => Promise<void>,
  ): void {
    const { promise, resolve } = Promise.withResolvers<void>();
    const key = kind === "reflect" ? "reflection" : "observation";
    const work: BufferWork = {
      kind: "buffer",
      epoch: this.transcriptEpoch,
      abort: new AbortController(),
      committed: promise,
      settle: resolve,
    };
    const isCurrent = () => this.isCurrent(key, work);
    this.setSlot(key, work);
    const finish = (outcome?: ModelOutcome<Output>) =>
      this.lock.run(async () => {
        if (!isCurrent()) return;
        let committed = false;
        try {
          if (!outcome) {
            this.deps.fail(this.id, "context");
          } else if (outcome.ok) {
            await accept(forRecord(outcome.text));
            if (isCurrent()) {
              this.modelServed(kind, outcome.text);
              committed = true;
            }
          } else {
            this.modelFailed(kind, outcome.attempts);
          }
        } catch {
          this.deps.fail(this.id, "context");
        } finally {
          if (isCurrent()) this.setSlot(key, IDLE);
          work.settle();
        }
        if (committed && continued && !this.preparing && this.waitingFor !== work)
          await continued().catch(() => this.deps.fail(this.id, "context"));
      });
    setImmediate(() => {
      if (!isCurrent()) return;
      void Promise.resolve()
        .then(prepare)
        .then((request) => (isCurrent() ? invoke(port, request, work.abort.signal) : undefined))
        .then(finish, () => finish());
    });
  }

  private modelFailed(kind: BackoffKind, attempts: readonly Attempt[]) {
    this.backoff = recordFailure(this.backoff, kind, this.deps.clock());
    this.deps.fail(this.id, kind, { attempts });
  }

  private modelServed(kind: BackoffKind, text: ModelText) {
    this.backoff = recordSuccess(this.backoff, kind);
    this.deps.succeeded(this.id, kind);
    this.deps.served(this.id, kind, text);
  }

  private title() {
    return this.deps.host.titleOf(this.id).catch(() => undefined);
  }

  private startBuffer(units: readonly Unit[], transcript: IndexedTranscript, bounded = false) {
    return this.bufferBatches(bounded ? observationBatches(units) : [units], transcript, bounded);
  }

  private async bufferBatches(
    [units, ...remaining]: readonly (readonly Unit[])[],
    transcript: IndexedTranscript,
    bounded: boolean,
  ) {
    const port = this.deps.observer;
    if (!units || !port || this.observation.kind !== "idle" || this.disposed) return;
    const snapshot = await this.deps.store.read(this.id);
    const facts = this.facts;
    const chunk = observationChunk(units);
    this.detach(
      "buffer",
      port,
      async () => ({
        ...observerMemory(snapshot, "buffer"),
        transcript: bounded
          ? renderBoundedTranscript(
              transcript,
              units,
              facts,
              this.deps.time.zone,
              OBSERVER_BATCH_TOKENS,
            )
          : renderTranscript(transcript, units, facts, this.deps.time.zone),
        priorTitle: await this.title(),
      }),
      (text) => this.commit({ kind: "buffer", chunk: { ...text, ...chunk } }),
      remaining.length ? () => this.bufferBatches(remaining, transcript, bounded) : undefined,
    );
  }

  private async block(transcript: IndexedTranscript, budget?: number) {
    const pending = await this.lock.run(() =>
      this.observation.kind === "buffer" ? this.observation : undefined,
    );
    if (pending) {
      this.waitingFor = pending;
      this.deps.changed(this.id);
      try {
        await waitFor(pending);
      } finally {
        this.waitingFor = undefined;
        this.deps.changed(this.id);
      }
    }
    const port = this.deps.observer;
    const plan = await this.lock.run(async () => {
      if (this.disposed || this.observation.kind === "block") return;
      if (pending && this.observation === pending) this.retire("observation");
      const { engine, section } = await this.deps.store.read(this.id);
      const canObserve = port?.available() ?? false;
      let plan =
        budget === undefined
          ? { ...planBlocking(transcript.units, engine, canObserve), publish: true }
          : planProfileBlocking(
              transcript.units,
              engine,
              canObserve,
              budget,
              hostStateTokens(section),
            );
      const activated = await this.activate(plan.activate, "block", transcript);
      if (budget !== undefined && activated) {
        plan = planProfileBlocking(
          transcript.units,
          activated.engine,
          canObserve,
          budget,
          hostStateTokens(activated.section),
        );
      }
      if (!port || plan.batches.length === 0 || this.disposed) return;
      const memory = observerMemory(
        await this.deps.store.read(this.id),
        plan.publish ? "block" : "buffer",
      );
      const batches = plan.batches.map((units) => ({
        chunk: observationChunk(units),
        request: {
          ...memory,
          transcript:
            budget === undefined
              ? renderTranscript(transcript, units, this.facts, this.deps.time.zone)
              : renderBoundedTranscript(
                  transcript,
                  units,
                  this.facts,
                  this.deps.time.zone,
                  OBSERVER_BATCH_TOKENS,
                ),
        },
      }));
      const work = this.reserveBlock(
        batches.reduce((sum, { chunk }) => sum + chunk.messageTokens, 0),
      );
      this.setSlot("observation", work);
      return { port, work, batches, publish: plan.publish };
    });
    if (!plan) return;
    const { work, batches } = plan;
    const chunks: ChunkDraft[] = [];
    try {
      const priorTitle = await this.title();
      for (let i = 0; i < batches.length; i += BLOCKING_CONCURRENCY) {
        if (!this.isCurrent("observation", work)) return;
        const results = await Promise.all(
          batches.slice(i, i + BLOCKING_CONCURRENCY).map(async ({ request, chunk }) => {
            const outcome = await invoke(plan.port, { ...request, priorTitle }, work.abort.signal);
            if (outcome.ok && this.isCurrent("observation", work)) {
              this.deps.served(this.id, "block", outcome.text);
            }
            return { chunk, outcome };
          }),
        );
        if (!this.isCurrent("observation", work)) return;
        for (const { chunk, outcome } of results) {
          if (!outcome.ok) {
            await this.lock.run(() => {
              if (this.isCurrent("observation", work)) this.modelFailed("block", outcome.attempts);
            });
            return;
          }
          chunks.push({ ...forRecord(outcome.text), ...chunk });
        }
      }
      await this.lock.run(async () => {
        if (!this.isCurrent("observation", work)) return;
        for (const chunk of chunks) {
          if (!this.isCurrent("observation", work)) return;
          await this.commit({ kind: "buffer", chunk });
        }
        if (plan.publish) {
          const { engine } = await this.deps.store.read(this.id);
          await this.activate(activatableChunks(engine, transcript.units), "block", transcript);
        }
        this.backoff = recordSuccess(this.backoff, "block");
        this.deps.succeeded(this.id, "block");
      });
    } finally {
      await this.lock.run(() => {
        if (this.isCurrent("observation", work)) this.retire("observation");
      });
    }
  }

  private async reflect(transcript: IndexedTranscript, publish = true) {
    const port = this.deps.reflector;
    const decision = await this.lock.run(async () => {
      const { engine, section } = await this.deps.store.read(this.id);
      if (!section || this.disposed) return;
      if (this.reflected && !reflectionIsLive(this.reflected, section)) this.reflected = undefined;
      const action = decideReflection({
        observationTokens: engine.observationTokens,
        hasBufferedReflection: this.reflected !== undefined,
        reflectionInFlight: this.reflection.kind !== "idle",
      });
      if (action === "activate-buffer") {
        if (publish) await this.activateReflection(transcript);
      } else if (port?.available() && !isBackedOff(this.backoff, "reflect", this.deps.clock())) {
        if (
          action === "start-buffer" ||
          (!publish && action === "sync" && this.reflection.kind === "idle")
        ) {
          const { request, candidate } = this.reflectionJob(section, "buffer");
          this.detach(
            "reflect",
            port,
            () => request,
            async (text) => {
              const result = { ...text, ...candidate };
              const { section } = await this.deps.store.read(this.id);
              if (!this.disposed && reflectionIsLive(result, section)) this.reflected = result;
            },
          );
        } else if (publish && action === "sync" && this.reflection.kind !== "block") {
          return {
            port,
            pending: this.reflection.kind === "buffer" ? this.reflection : undefined,
          };
        }
      }
    });
    if (!decision) return;
    await waitFor(decision.pending);
    const sync = await this.lock.run(async () => {
      if (this.disposed || this.reflection.kind === "block") return;
      if (decision.pending && this.reflection === decision.pending) this.retire("reflection");
      if (await this.activateReflection(transcript)) return;
      if (isBackedOff(this.backoff, "reflect", this.deps.clock())) return;
      const snapshot = await this.deps.store.read(this.id);
      const { section } = snapshot;
      if (!section || this.disposed) return;
      const job = this.reflectionJob(section, "sync");
      const work = this.reserveBlock();
      this.setSlot("reflection", work);
      return { ...job, work };
    });
    if (!sync) return;
    const { request, candidate, work } = sync;
    try {
      if (!this.isCurrent("reflection", work)) return;
      const outcome = await invoke(decision.port, request, work.abort.signal);
      await this.lock.run(async () => {
        if (!this.isCurrent("reflection", work)) return;
        if (outcome.ok) {
          await this.publishReflection({ ...forRecord(outcome.text), ...candidate }, transcript);
          this.modelServed("reflect", outcome.text);
        } else {
          this.modelFailed("reflect", outcome.attempts);
        }
      });
    } finally {
      await this.lock.run(() => {
        if (this.isCurrent("reflection", work)) this.retire("reflection");
      });
    }
  }

  private reflectionJob(
    section: SectionInputs,
    mode: ReflectInput["mode"],
  ): { request: ReflectInput; candidate: Candidate } {
    let tokens = section.reflection?.observationTokens ?? 0;
    const chunks = [];
    for (const chunk of section.chunks) {
      if (mode === "buffer" && tokens >= THRESHOLDS.reflectionBufferAt && chunks.length > 0) break;
      chunks.push(chunk);
      tokens += chunk.observationTokens;
    }
    return {
      request: {
        mode,
        observations: activeObservations({ ...section, chunks }),
        targetTokens: mode === "sync" ? THRESHOLDS.reflectionTokens : Math.round(tokens * 0.75),
      },
      candidate: {
        id: randomUUID(),
        basis: { reflectionId: section.reflection?.id, chunkIds: chunks.map(({ id }) => id) },
      },
    };
  }

  private async publishReflection(candidate: ReflectionCandidate, transcript: IndexedTranscript) {
    const { engine, section } = await this.deps.store.read(this.id);
    const hostState = await this.captureState(
      transcript,
      omittedUnitIds(applyPrefixChange(engine, exemptUnitIds(transcript.units))),
      section?.hostState,
    );
    await this.commit({ kind: "reflect", candidate, visibleUnits: transcript.units, hostState });
  }

  private async activateReflection(transcript: IndexedTranscript): Promise<boolean> {
    const candidate = this.reflected;
    if (!candidate || this.disposed) return false;
    const { section } = await this.deps.store.read(this.id);
    if (!reflectionIsLive(candidate, section)) {
      this.reflected = undefined;
      return false;
    }
    await this.publishReflection(candidate, transcript);
    this.reflected = undefined;
    return true;
  }
}
