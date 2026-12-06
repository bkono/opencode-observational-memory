import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyActivation,
  applyBuffer,
  applyReadRule,
  computeStatus,
  continueRunStart,
  decideProfileStep,
  decideReflection,
  decideRunStart,
  decideStep,
  EMPTY_STATE,
  exemptUnitIds,
  observationBatches,
  planBlocking,
  planProfileBlocking,
  safetyBudget,
} from "../src/engine/index.ts";
import { resolveAutoActivationTTL } from "../src/upstream/activation-ttl.ts";

const root = process.argv[2];
assert.ok(root, "Usage: node scripts/replay-activation.mjs <trace directory> [--one-hour]");
assert.ok(process.argv[3] === undefined || process.argv[3] === "--one-hour");
const files = readdirSync(root)
  .filter((name) => /^m_.*\.json$/.test(name))
  .sort();
assert.ok(files.length, "No m_*.json traces");
const gates = {
  canObserve: true,
  bufferInFlight: false,
  bufferBackedOff: false,
  blockBackedOff: false,
};
const simulatedCacheLifetime = 3_600_000;

function trace(file) {
  let idle = true;
  let before = 0;
  let previous = 0;
  let newestInput;
  let errors = 0;
  const calls = [];
  for (const row of JSON.parse(readFileSync(join(root, file), "utf8"))) {
    if (row.type === "idle") idle = true;
    if (row.type === "user" || row.type === "synthetic") newestInput = row.type;
    if (row.type !== "assistant") continue;
    if (row.error || !row.tokens) {
      errors++;
      idle = false;
      newestInput = undefined;
      continue;
    }
    const { input, cache } = row.tokens;
    const tokens = input + cache.read + cache.write;
    assert.ok(Number.isFinite(tokens) && tokens > 0, "Missing measured input");
    const at = row.time.created;
    calls.push({
      provider: row.model.providerID,
      scope: row.model.id,
      at,
      gap: at - previous,
      wake: idle,
      pseudoStart: newestInput !== undefined,
      role: newestInput === undefined ? "assistant" : "user",
      injected: newestInput === "synthetic",
      context: tokens,
      // No compaction appears in the traces. Small decreases in provider accounting do not remove history.
      added: previous ? Math.max(0, tokens - before) : 0,
      cold: cache.read < tokens * 0.05,
      previous,
    });
    before = Math.max(before, tokens);
    previous = at;
    idle = false;
    newestInput = undefined;
  }
  return { calls, errors };
}

function simulate(calls, profile) {
  const units = [];
  const fixed = calls[0].context;
  const provider = calls[0].provider;
  const writes = provider === "claude-agent" ? 2 : 1;
  const ttl =
    process.argv[3] === "--one-hour"
      ? simulatedCacheLifetime
      : resolveAutoActivationTTL({ provider, modelId: calls[0].scope });
  // Local `model.list` input windows for the two models in these traces.
  const window = provider === "claude-agent" ? 1_000_000 : 500_000;
  const budget = safetyBudget(window, fixed);
  let state = EMPTY_STATE;
  let seq = 0;
  let activations = 0;
  let reflections = 0;
  let bufferedReflection = false;
  let cost = 0;
  let observationInput = 0;
  let maxInput = 0;

  const observe = (selected) => {
    const messageTokens = selected.reduce((total, unit) => total + unit.tokens, 0);
    observationInput += messageTokens;
    state = applyBuffer(state, {
      id: String(++seq),
      unitIds: selected.map(({ id }) => id),
      messageTokens,
      observationTokens: Math.round(messageTokens * 0.1),
    });
  };
  for (const [i, call] of calls.entries()) {
    units.push({
      id: String(i),
      role: call.role,
      injected: call.injected,
      observable: true,
      tokens: call.added,
      toolCallIds: [],
      toolResultIds: [],
    });
    const view = applyReadRule(units);
    const timing = {
      now: call.at,
      lastActivityAt: call.previous || undefined,
      provider: call.provider,
      lastProvider: call.provider,
      cacheTtlMs: ttl,
    };
    const previousActivations = activations + reflections;
    const activate = (chunks) => {
      if (!chunks.length) return;
      state = applyActivation(state, chunks, exemptUnitIds(view));
      activations++;
    };
    function perform(actions) {
      for (const action of actions) {
        if (action.kind === "buffer") {
          for (const batch of action.bounded ? observationBatches(action.units) : [action.units])
            observe(batch);
        } else if (action.kind === "activate") activate(action.chunks);
        else if (action.kind === "block") {
          const plan =
            action.budget === undefined
              ? { ...planBlocking(view, state, true), publish: true }
              : planProfileBlocking(view, state, true, action.budget);
          activate(plan.activate);
          for (const batch of plan.batches) observe(batch);
          if (plan.publish && plan.batches.length) activate(state.buffered);
        } else {
          const decision = decideReflection({
            observationTokens: state.observationTokens,
            hasBufferedReflection: bufferedReflection,
            reflectionInFlight: false,
          });
          if (decision === "start-buffer") bufferedReflection = true;
          else if (
            action.publish !== false &&
            (decision === "activate-buffer" || decision === "sync")
          ) {
            const size = Math.min(20_000, state.observationTokens);
            state = {
              ...state,
              observationTokens: state.observationTokens - Math.round(size * 0.25),
            };
            bufferedReflection = false;
            reflections++;
          }
        }
      }
    }
    if (profile) {
      const start = profile.atWakeOnly ? call.wake : call.pseudoStart;
      perform(decideProfileStep(view, state, gates, profile, start ? timing : undefined, budget));
    } else if (call.pseudoStart) {
      perform(decideRunStart(view, state, timing));
      perform(continueRunStart(view, state, gates));
    } else perform(decideStep(view, state, gates));
    const { pendingTokens } = computeStatus(view, state);
    const pinned = view.filter(
      ({ id }) => state.observedUnitIds.has(id) && state.exemptUnitIds.has(id),
    );
    const projected =
      fixed +
      pendingTokens +
      state.observationTokens +
      pinned.reduce((sum, u) => sum + u.tokens, 0);
    const cold =
      call.cold ||
      call.gap >= simulatedCacheLifetime ||
      activations + reflections !== previousActivations;
    const uncached = cold ? projected : Math.min(projected, call.added);
    cost += uncached * writes + (projected - uncached) * 0.1;
    maxInput = Math.max(maxInput, projected);
  }
  return {
    activations,
    reflections,
    weightedInput: Math.round(cost),
    observerInput: observationInput,
    maxInput,
  };
}

const profiles = [
  ["default", undefined],
  ["thresholdOnly", { pendingTokens: 100_000, atWakeOnly: false }],
  ["wakeOnly100k", { pendingTokens: 100_000, atWakeOnly: true }],
  ["wakeOnly150k", { pendingTokens: 150_000, atWakeOnly: true }],
];
const results = files.map((file, i) => {
  const { calls, errors } = trace(file);
  return {
    trace: i + 1,
    provider: calls[0].provider,
    calls: calls.length,
    errors,
    wakes: calls.filter(({ wake }) => wake).length,
    ...Object.fromEntries(profiles.map(([name, profile]) => [name, simulate(calls, profile)])),
  };
});
const totals = Object.fromEntries(
  profiles.map(([name]) => [
    name,
    Object.fromEntries(
      ["activations", "reflections", "weightedInput", "observerInput"].map((key) => [
        key,
        results.reduce((sum, result) => sum + result[name][key], 0),
      ]),
    ),
  ]),
);
console.log(
  JSON.stringify(
    {
      sessions: results.length,
      calls: results.reduce((sum, row) => sum + row.calls, 0),
      totals,
      results,
    },
    null,
    2,
  ),
);
