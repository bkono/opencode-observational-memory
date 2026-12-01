import assert from "node:assert/strict";

const ALPHA = "- Fixture marker alpha records the first session turn.";
const BETA = "- Fixture marker beta records the second session turn.";
const BUFFERED = "- Fixture marker buffered has not been activated.";
const MARKER = "- A fixture tool output contains ledger rows. Recall the raw detail if needed.";

export function seeds(lane) {
  if (lane === "L4") {
    return [
      { user: "P4-1", groups: [ALPHA] },
      { user: "P4-1", groups: [BUFFERED], buffer: true },
    ];
  }
  if (["L5", "L5b", "L5c", "L6", "L7", "L7b"].includes(lane)) {
    return [
      { user: "P4-1", groups: [ALPHA] },
      { user: "P4-2", groups: [BETA] },
    ];
  }
  if (lane === "L8" || lane === "L8b") {
    return [{ user: "P4-2", groups: [MARKER], omitEarlier: true }];
  }
  return [];
}

const short = (step) => `P4-${step}. Reply exactly READY. Do not use tools.`;
const entriesFor = (traces, sessionID, event) =>
  traces().filter((item) => item.sessionID === sessionID && item.event === event);

function lastHook(traces, sessionID) {
  const hook = entriesFor(traces, sessionID, "hook").at(-1);
  assert.ok(hook, `No context hook for ${sessionID}`);
  return hook;
}

function requirePrefix(hook) {
  assert.match(hook.prefix ?? "", /^[0-9a-f]{64}$/);
  return hook.prefix;
}

function responseText(rows) {
  return rows
    .findLast(({ type }) => type === "assistant")
    ?.content.flatMap(({ type, text }) => (type === "text" ? [text] : []))
    .join("\n");
}

export async function phase4(lane, { api, create, own, send, sessionID, traces, until, restart }) {
  const prompt = (step) => send(sessionID, short(step));
  const latest = (id = sessionID) => lastHook(traces, id);
  const prefix = (id = sessionID) => requirePrefix(latest(id));
  const wait = (id) => api("POST", `/api/experimental/session/${id}/wait`);
  const messages = (id) => api("GET", `/api/session/${id}/message?limit=50&order=asc`);
  const stage = (id, messageID) =>
    api("POST", `/api/session/${id}/revert/stage`, { messageID, files: false });
  const fork = (before) =>
    api("POST", `/api/session/${sessionID}/fork`, before ? { before } : {}).then(own);
  const forkTrace = (id) => {
    const [counts] = entriesFor(traces, id, "fork");
    assert.ok(counts, `No persisted fork for ${id}`);
    return { bound: counts.bound, unbound: counts.unbound, copied: counts.copied };
  };
  async function compact() {
    await api("POST", `/api/session/${sessionID}/compact`, {});
    await wait(sessionID);
    const [event] = entriesFor(traces, sessionID, "compaction");
    assert.ok(event?.keepID);
    const checkpoint = (await messages(sessionID)).findLast(
      ({ type, status }) => type === "compaction" && status === "completed",
    );
    assert.ok(checkpoint?.id, "Expected a completed native host checkpoint");
    return checkpoint.id;
  }
  async function assertRewind(id, expectedPrefix) {
    assert.equal(
      prefix(id),
      expectedPrefix,
      "Expected the block from before the reverted boundary",
    );
    const entries = entriesFor(traces, id, "rewind");
    assert.equal(entries.length, 1, "Revert must append exactly one rewind");
    return { to: entries[0].to, source: entries[0].source };
  }

  if (lane === "L4") {
    await prompt(1);
    const pre = latest();
    assert.equal(pre.buffered, 1);
    await restart();
    assert.equal(entriesFor(traces, sessionID, "cleanup").at(-1)?.drained, true);
    await prompt(2);
    const post = latest();
    assert.equal(requirePrefix(post), requirePrefix(pre));
    assert.equal(post.buffered, 1);
    assert.equal(entriesFor(traces, sessionID, "seed").length, 2, "Restart must not reseed");
    const processes = [
      ...new Set(
        traces()
          .filter(({ event }) => event === "setup")
          .map(({ pid }) => pid),
      ),
    ];
    assert.equal(processes.length, 2, "The same session must use two server processes");
    return {
      sessionID,
      preSha: pre.prefix,
      postSha: post.prefix,
      buffered: [pre.buffered, post.buffered],
      processes,
    };
  }

  if (lane === "L5" || lane === "L5b" || lane === "L5c") {
    await prompt(1);
    const before = prefix();
    const { id: p2 } = await prompt(2);
    const second = prefix();
    assert.notEqual(second, before);
    assert.equal((await stage(sessionID, p2)).messageID, p2);
    if (lane === "L5c") {
      await compact();
      await until(({ event }) => event === "revert-withheld", "withheld revert event", 20_000);
      assert.deepEqual(
        entriesFor(traces, sessionID, "rewind").map(({ to, source }) => ({ to, source })),
        [{ to: p2, source: "history" }],
        "Compaction must reconcile before the next context hook",
      );
    }
    await prompt(3);
    const rewind = await assertRewind(sessionID, before);
    assert.equal(rewind.to, p2, "Rewind uses the first deleted indexed unit");
    if (lane === "L5b") {
      assert.equal(rewind.source, "history");
      await until(({ event }) => event === "revert-processed", "delayed revert completion", 20_000);
      await assertRewind(sessionID, before);
    }
    return { sessionID, before, second, after: prefix(), rewind };
  }

  if (lane === "L6") {
    await prompt(1);
    const before = prefix();
    const { id: p2 } = await prompt(2);
    const second = prefix();
    assert.notEqual(second, before);
    const truncated = await fork(p2);
    const full = await fork();
    await send(truncated, short(3));
    await send(full, short(3));
    assert.equal(prefix(truncated), before);
    assert.equal(prefix(full), second);
    await prompt(3);
    assert.equal(prefix(), second);
    return {
      sessionID,
      before,
      second,
      forks: [
        { id: truncated, sha: prefix(truncated), ...forkTrace(truncated) },
        { id: full, sha: prefix(full), ...forkTrace(full) },
      ],
    };
  }

  if (lane === "L7" || lane === "L7b") {
    await prompt(1);
    const before = prefix();
    const checkpoint = await compact();
    await prompt(2);
    const second = prefix();
    assert.notEqual(second, before);
    const child = await fork();
    await send(child, short(3));
    const forkSha = prefix(child);
    const counts = forkTrace(child);
    assert.ok(counts.unbound > 0, "Compacted fork must have hidden indexed units");
    assert.ok(counts.bound > 0, "Compacted fork must also bind a visible row");
    assert.equal(counts.copied, 4, "Compacted fork must carry both chunks and their activations");
    assert.equal(forkSha, second);
    let rewind;
    if (lane === "L7b") {
      const copy = (await messages(child)).findLast(({ type }) => type === "compaction");
      assert.ok(copy?.id && copy.id !== checkpoint);
      await stage(child, copy.id);
      await send(child, short(4));
      rewind = await assertRewind(child, before);
      assert.equal(rewind.to, checkpoint, "A fork rewind stores a canonical source id");
    }
    return { sessionID, child, before, second, forkSha, ...counts, outcome: "full", rewind };
  }

  if (lane === "L8" || lane === "L8b") {
    await send(
      sessionID,
      "P4-1. Call om_fixture with bulk=true, batch=1 exactly once. Then reply READY without repeating the ledger.",
    );
    assert.equal(entriesFor(traces, sessionID, "fixture").length, 1);
    let range;
    if (lane === "L8b") {
      await prompt(2);
      const seeded = entriesFor(traces, sessionID, "seed").at(-1);
      range = seeded?.groups[0]?.range;
      assert.ok(range);
      await compact();
    }
    const firstHook = latest().call;
    await send(
      sessionID,
      `P4-${range ? "3" : "2"}. What is the receipt for row 17? This detail is in the earlier ledger. Use om_recall with ${
        range
          ? `range "${range}". Follow its pointer in one Code Mode call. Find row 17 inside the script and print only that row, not the full message page`
          : "the observation group's range"
      }. Do not call om_fixture again. Reply with the exact receipt.`,
    );
    const calls = entriesFor(traces, sessionID, "fixture").length;
    assert.equal(calls, 1, "om_fixture must not run after the recall question");
    const results = entriesFor(traces, sessionID, "recall-result");
    assert.ok(
      results.some(({ receipt, pointer }) => (range ? pointer : receipt)),
      "om_recall must return the raw receipt or older-history pointer",
    );
    const asked = entriesFor(traces, sessionID, "hook").filter(({ call }) => call > firstHook);
    assert.ok(asked.length && asked.every(({ fixtureProjected }) => !fixtureProjected));
    if (!range) assert.ok(asked.some(({ fixtureVisible }) => fixtureVisible));
    const historyReads = entriesFor(traces, sessionID, "history-read");
    if (range)
      assert.ok(
        historyReads.some(({ codeMode }) => codeMode),
        "Expected a Code Mode history read",
      );
    const answer = responseText(await messages(sessionID));
    assert.match(answer ?? "", /\b5389\b/);
    return {
      sessionID,
      fixtureCallsAfterQuestion: calls - 1,
      results,
      historyReads: historyReads.length,
      answer,
    };
  }

  assert.equal(lane, "L9");
  async function childOf(parent) {
    const childPrompt =
      "Use the subagent tool with the general agent and ask it to reply only OK. Then acknowledge that you delegated it.";
    const prior = new Set(
      traces()
        .filter(({ lane }) => lane === "child")
        .map(({ sessionID }) => sessionID),
    );
    await send(parent, childPrompt);
    const { sessionID: id } = await until(
      ({ lane, sessionID }) => lane === "child" && !prior.has(sessionID),
      "subagent context trace",
      40_000,
    );
    const details = await api("GET", `/api/session/${id}`);
    assert.equal(details.parentID, parent);
    await own(details);
    await wait(id);
    assert.match(responseText(await messages(id)) ?? "", /\bOK\b/i);
    const child = latest(id);
    assert.equal(child.rawSha, child.projectedSha);
    assert.equal(child.requestSha, child.projectedRequestSha);
    assert.ok(!child.tools.includes("om_recall"));
    return { id, tools: child.tools, rawSha: child.rawSha, projectedSha: child.projectedSha };
  }
  const on = await childOf(sessionID);
  await restart("L9-off");
  const baseline = await childOf(await create());
  assert.deepEqual(on.tools, baseline.tools);
  return { sessionID, on, baseline };
}
