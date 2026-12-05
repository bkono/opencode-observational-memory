import { setTimeout as delay } from "node:timers/promises";
import type { Plugin } from "@opencode/plugin";
import type { ObservationText } from "./store.ts";
import { composeReflectionExtractors } from "./upstream/built-in-extractors.ts";
import { stripExtractorSections } from "./upstream/extractor.ts";

type Generate = Plugin.Context["experimental"]["generate"]["text"];
type ModelRef = NonNullable<NonNullable<Parameters<Generate>[0]>["model"]>;
type HostModel = Awaited<ReturnType<Plugin.Context["model"]["list"]>>["data"][number];
type ListedModel = Pick<HostModel, "providerID" | "id"> & {
  readonly variants: readonly Pick<HostModel["variants"][number], "id">[];
};

export const DEFAULT_CHAIN = [
  "openai/gpt-6.1-terra#medium",
  "openai/gpt-6-luna#medium",
  "openai/gpt-5.6-luna",
  "claude-agent/haiku",
] as const;

const RETIRED_SECTIONS = composeReflectionExtractors({ continuationHints: true });

export function withoutContinuationHints(text: string): string {
  return stripExtractorSections(text, RETIRED_SECTIONS);
}

function parseModelRef(ref: string): ModelRef | undefined {
  const match = /^([^/#]+)\/([^#]+)(?:#([^#]+))?$/.exec(ref);
  if (!match?.[1] || !match[2]) return;
  const [, providerID, id, variant] = match;
  return { providerID, id, ...(variant && variant !== "default" ? { variant } : {}) };
}

function label({ providerID, id, variant }: ModelRef): string {
  return `${providerID}/${id}${variant ? `#${variant}` : ""}`;
}

export function chainFrom(option: unknown): readonly ModelRef[] {
  const overrides = Array.isArray(option) ? option : [option];
  const refs = new Map<string, ModelRef>();
  for (const value of [...overrides, ...DEFAULT_CHAIN]) {
    if (typeof value !== "string") continue;
    const ref = parseModelRef(value);
    if (ref) refs.set(label(ref), ref);
  }
  return [...refs.values()];
}

type FailureKind = "transient" | "permanent" | "timeout" | "unusable";

export interface Attempt {
  readonly model: string;
  readonly kind: FailureKind;
  readonly tag?: string;
  readonly reason?: string;
  readonly status?: number;
  readonly message: string;
}

const TRANSIENT_PROVIDER_REASONS = new Set(["rate_limit", "overloaded", "provider"]);

function classify(error: unknown): Omit<Attempt, "model"> {
  if (!error || typeof error !== "object") return { kind: "permanent", message: String(error) };
  const tag = "_tag" in error && typeof error._tag === "string" ? error._tag : undefined;
  const reason = "reason" in error && typeof error.reason === "string" ? error.reason : undefined;
  const status = "status" in error && typeof error.status === "number" ? error.status : undefined;
  const message =
    "message" in error && typeof error.message === "string" ? error.message : "Model error";
  const transient =
    tag === "Generate.ModelNotFoundError" ||
    (tag === "Generate.ProviderRequestError" &&
      reason !== undefined &&
      TRANSIENT_PROVIDER_REASONS.has(reason));
  return { kind: transient ? "transient" : "permanent", tag, reason, status, message };
}

export class ChainError extends Error {
  constructor(readonly attempts: readonly Attempt[]) {
    super("No observer model served the request");
  }
}

export interface ChainResult<T> {
  readonly value: T;
  readonly model: string;
  readonly attempts: readonly Attempt[];
}

export interface ModelText extends ObservationText {
  readonly model: string;
  readonly attempts: readonly Attempt[];
}

interface ChainDeps {
  readonly chain: readonly ModelRef[];
  readonly generate: (
    request: { prompt: string; model: ModelRef },
    options: { signal: AbortSignal },
  ) => Promise<{ text: string }>;
  readonly list: () => Promise<readonly ListedModel[]>;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly timeout?: (ms: number) => AbortSignal;
}

const RETRY_DELAYS = [1_000, 4_000];
const TIMEOUT_MS = 120_000;

export class ModelChain {
  readonly #sleep: NonNullable<ChainDeps["sleep"]>;
  readonly #timeout: NonNullable<ChainDeps["timeout"]>;
  #candidates: readonly ModelRef[] = [];
  #reason: string | undefined = "Model catalog not loaded";
  #refreshID = 0;
  #appliedRefreshID = 0;

  constructor(private readonly deps: ChainDeps) {
    this.#sleep = deps.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
    this.#timeout = deps.timeout ?? AbortSignal.timeout;
  }

  status() {
    return {
      chain: this.deps.chain.map(label),
      available: this.#candidates.map(label),
      reason: this.#reason,
    };
  }

  available(): boolean {
    return this.#candidates.length !== 0;
  }

  async refresh(): Promise<void> {
    const id = ++this.#refreshID;
    try {
      const models = await this.deps.list();
      if (id < this.#appliedRefreshID) return;
      this.#appliedRefreshID = id;
      this.#candidates = this.deps.chain.filter((ref) =>
        models.some(
          (model) =>
            model.providerID === ref.providerID &&
            model.id === ref.id &&
            (!ref.variant || model.variants.some(({ id }) => id === ref.variant)),
        ),
      );
      this.#reason = this.available() ? undefined : "No OM candidate is available";
    } catch {
      if (id < this.#appliedRefreshID) return;
      this.#appliedRefreshID = id;
      this.#reason = "Model catalog request failed";
    }
  }

  async run<T>(
    prompt: string,
    accept: (text: string) => T | undefined,
    owner: AbortSignal,
  ): Promise<ChainResult<T>> {
    const attempts: Attempt[] = [];
    owner.throwIfAborted();
    for (const ref of this.#candidates) {
      const model = label(ref);
      for (let retry = 0; ; retry++) {
        owner.throwIfAborted();
        const timeout = this.#timeout(TIMEOUT_MS);
        const signal = AbortSignal.any([owner, timeout]);
        let text: string | undefined;
        let failure: Omit<Attempt, "model">;
        try {
          ({ text } = await this.deps.generate({ prompt, model: ref }, { signal }));
          signal.throwIfAborted();
          failure = { kind: "transient", message: "Empty model response" };
        } catch (error) {
          owner.throwIfAborted();
          text = undefined;
          failure = timeout.aborted
            ? { kind: "timeout", message: "Model attempt timed out" }
            : classify(error);
        }
        if (text?.trim()) {
          const value = accept(text);
          if (value !== undefined) return { value, model, attempts };
          failure = { kind: "unusable", message: "Model output could not be used" };
        }
        attempts.push({ model, ...failure });
        const wait = RETRY_DELAYS[retry];
        if (failure.kind !== "transient" || wait === undefined) break;
        try {
          await this.#sleep(wait, owner);
        } catch (error) {
          owner.throwIfAborted();
          throw error;
        }
      }
    }
    throw new ChainError(attempts);
  }
}

export async function watchModels(
  event: {
    subscribe(options: { types: ["model.updated"]; signal: AbortSignal }): AsyncIterable<unknown>;
  },
  chain: ModelChain,
  signal: AbortSignal,
  changed?: () => void,
): Promise<void> {
  for await (const _ of event.subscribe({ types: ["model.updated"], signal })) {
    const before = JSON.stringify(chain.status());
    await chain.refresh();
    if (JSON.stringify(chain.status()) !== before && !signal.aborted) changed?.();
  }
}
