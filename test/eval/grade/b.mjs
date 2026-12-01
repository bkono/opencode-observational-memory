import { nearestRank } from "./latency.mjs";

export function gradeHooks(hooks, load) {
  const ms = [];
  const slow = [];
  const blockedBelowBackstop = [];
  let missing = 0;
  let excluded = 0;
  for (const hook of hooks) {
    const { pendingTokens, hookMs, blocked } = hook;
    if (!Number.isFinite(pendingTokens) || pendingTokens < 0 || typeof blocked !== "boolean") {
      missing++;
    } else if (blocked || pendingTokens >= 60_000) {
      excluded++;
      if (blocked && pendingTokens < 60_000) blockedBelowBackstop.push(hook);
    } else if (!Number.isFinite(hookMs) || hookMs < 0) {
      missing++;
    } else {
      ms.push(hookMs);
      if (hookMs >= 50) slow.push(hook);
    }
  }
  ms.sort((a, b) => a - b);
  return {
    ok: ms.length > 0 && !slow.length && !blockedBelowBackstop.length && !missing,
    measured: ms.length,
    excluded,
    slow,
    blockedBelowBackstop,
    missing,
    p50: nearestRank(ms, 0.5),
    p95: nearestRank(ms, 0.95),
    max: ms.at(-1) ?? null,
    load,
  };
}
