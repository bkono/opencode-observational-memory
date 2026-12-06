import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeRequests } from "./state.mjs";

export const ORCHESTRATOR_LANES = ["L20-openai", "L20-claude"];
export const ORCHESTRATOR = "om-orchestrator-fixture";
export const WORKER = "om-openai-worker-fixture";
export const LIVE_THRESHOLD = 30_000;

export async function orchestratorLane({ api, project, sessionID, traces, until, archive, model }) {
  const route = `/api/session/${sessionID}`;
  const wait = () => api("POST", `/api/experimental/session/${sessionID}/wait`);
  const parent = () => traces().filter((event) => event.sessionID === sessionID);
  const observed = (n) =>
    parent().filter(
      ({ event, record }) =>
        event === "record" && record.kind === "activation" && record.trigger === "threshold",
    )[n];
  const evidence = [];
  for (let i = 1; i <= 2; i++) {
    const before = parent().length;
    const release = join(project, `release-${i + 3}`);
    const dispatch = `Call om_fixture with batch=${i} and bulk=true once to load the ledger. Then call subagent with agent="${WORKER}", description="Check the fixture ledger", and prompt="Call om_fixture with batch=${i + 3} and bulk=false. Wait for its result, then reply CHILD-${i}." Dispatch exactly one worker. Then call om_fixture with batch=6 and bulk=false once to confirm the ledger is ready. Finish the turn without waiting for the child. When a new background-result arrives, reply exactly PROCESSED and call no tools.`;
    await api("POST", `${route}/prompt`, { text: dispatch });
    const child = await until(
      ({ event, parentID, batch }) =>
        event === "orchestrator-child-hold" && parentID === sessionID && batch === i + 3,
      `worker ${i} waiting`,
      90_000,
    );
    try {
      await wait();
      const { time } = await api("GET", route);
      assert.ok(time.idle >= time.busy, "Parent did not become idle before the child settled");
      assert.equal(observed(i - 1), undefined, "OM activated before the child woke the parent");
      const loaded = parent()
        .slice(before)
        .find(({ event, batch, bulk }) => event === "fixture" && batch === i && bulk);
      assert.ok(loaded && loaded.tokens >= LIVE_THRESHOLD);
      const ready = await until(
        ({ event, record, sessionID: owner }) =>
          owner === sessionID &&
          event === "record" &&
          record.kind === "chunk" &&
          record.messageTokens >= LIVE_THRESHOLD &&
          !evidence.some(({ chunkIDs }) => chunkIDs.includes(record.id)),
        `round ${i} oversized unit buffered`,
        90_000,
      );
      const barrier = parent()
        .slice(before)
        .find(({ event }) => event === "orchestrator-buffer-ready");
      assert.equal(
        barrier?.chunkID,
        ready.record.id,
        "No ready oversized chunk before a mid-run model request",
      );
      assert.ok(parent().some(({ event, call }) => event === "hook" && call > barrier.call));
      writeFileSync(release, "");
      const landed = await until(
        ({ event, sessionID: owner, record }) =>
          owner === sessionID &&
          event === "record" &&
          record.kind === "activation" &&
          record.chunkIds.includes(ready.record.id),
        `wake ${i} activates ready observations`,
        90_000,
      );
      await wait();
      const { call, record } = landed;
      assert.ok(record.chunkIds.includes(ready.record.id));
      const requests = parent().filter(({ event }) => event === "activation-policy");
      const activation = requests[call - 1];
      assert.equal(activation.agent, ORCHESTRATOR);
      assert.equal(activation.runStart, true);
      assert.ok(activation.busy > time.idle, "The activation was not in a new execution");
      const hooks = parent().filter(({ event }) => event === "hook");
      const hook = hooks.find((event) => event.call === call);
      assert.equal(
        hook.backgroundChild,
        child.sessionID,
        "The activating request did not carry the released child result",
      );
      assert.ok(hook.pendingTokens >= LIVE_THRESHOLD);
      assert.ok(hook.prefix);
      assert.ok(requests.some(({ runStart, actions }) => !runStart && actions.includes("buffer")));
      const messages = await api("GET", `${route}/message?limit=80&order=asc`);
      const resultAt = messages.findIndex(
        ({ type, metadata }) =>
          type === "synthetic" &&
          metadata?.source === "subagent" &&
          metadata.childID === child.sessionID,
      );
      assert.ok(resultAt >= 0);
      const beforeWake = messages
        .slice(0, resultAt)
        .findLast(({ type, tokens }) => type === "assistant" && tokens);
      const afterWake = messages
        .slice(resultAt + 1)
        .find(({ type, tokens }) => type === "assistant" && tokens);
      assert.ok(beforeWake && afterWake, "Expected provider usage around the wake");
      evidence.push({
        call,
        busy: activation.busy,
        previousIdle: time.idle,
        pendingTokens: hook.pendingTokens,
        chunkIDs: record.chunkIds,
        prefix: hook.prefix,
        usage: { beforeWake: beforeWake.tokens, onWake: afterWake.tokens },
      });
    } finally {
      writeFileSync(release, "");
      await api("POST", `/api/experimental/session/${child.sessionID}/wait`);
      await archive(child.sessionID);
    }
  }
  assert.equal(new Set(evidence.map(({ prefix }) => prefix)).size, 2);
  assert.equal(
    parent().filter(({ event, record }) => event === "record" && record.kind === "activation")
      .length,
    2,
  );
  const inputs = traces().filter(
    ({ event, kind, ok }) => event === "generate" && kind === "observe" && ok,
  );
  assert.ok(inputs.length >= 2 && inputs.every(({ promptTokens }) => promptTokens < 16_000));
  const claude = model.providerID === "claude-agent" ? await claudeRequests(project) : undefined;
  const native = evidence.map(({ prefix }) => {
    const requests = claude?.filter(({ blocks }) =>
      blocks.some((block) => block.prefix === prefix),
    );
    if (requests) assert.ok(requests.length, "Claude native input missed the activated prefix");
    return (
      requests && {
        nativeIDs: [...new Set(requests.map(({ nativeID }) => nativeID))],
        requests: requests.length,
      }
    );
  });
  return {
    model,
    evidence,
    observedInputs: inputs.map(({ promptTokens }) => promptTokens),
    ...(claude && { native }),
  };
}
