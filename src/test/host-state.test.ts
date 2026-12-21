import { expect, test, vi } from "vitest";
import { parseActivationConfig } from "../activation-config.ts";
import { captureHostState, parseSkillTokens } from "../host-state.ts";
import { memoryStorage } from "../store.ts";
import { type RequestMessage, transcriptTape } from "../units.ts";
import { bulk, fixture, MINUTE, requestEvent, SID, text } from "./context-fixtures.ts";

const goal = "<untrusted_objective>\nVerify &amp; report\n</untrusted_objective>";
const todos = [{ content: "Publish the result", status: "pending" }];

test.each([1, 5, 13])("B34: append-only projection with host updates (seed %s)", async (seed) => {
  let active = "Verify & report";
  const f = fixture({ host: { activeGoal: async () => active } });
  f.user("Start");
  const kickoff = f.user(goal, "injected", true);
  const todo = todoCall(f, { todos });
  f.assistant(bulk(5_000));
  await f.buffer("first", [kickoff, todo], 80);
  f.advance(11 * MINUTE);
  f.user("Continue");
  let previous = (await f.send()).messages;
  const first = JSON.stringify(previous[0]);
  expect(first).toContain("Publish the result");
  for (let i = 0; i < 18; i++) {
    f.advance(200);
    if ((i + seed) % 4 === 0)
      todoCall(f, { todos: [{ content: `Updated item ${i}`, status: "completed" }] });
    if ((i + seed) % 6 === 0) {
      active = `New objective ${i}`;
      f.user(`<untrusted_objective>\n${active}\n</untrusted_objective>`, "injected", true);
    }
    f.user(i % 2 === 0 ? `Child ${i} started` : `Child ${i - 1} finished`, "injected");
    f.assistant();
    const current = (await f.send()).messages;
    expect(JSON.stringify(current[0])).toBe(first);
    expect(current.slice(0, previous.length)).toEqual(previous);
    previous = current;
  }
  expect(f.store.records(SID).filter(({ kind }) => kind === "activation")).toHaveLength(1);
});

function todoCall(f: ReturnType<typeof fixture>, input: unknown, failed = false) {
  const id = f.tool("Todos updated");
  const assistant = f.raw.at(-2);
  const result = f.raw.at(-1);
  if (assistant?.role !== "assistant" || result?.role !== "tool")
    throw new Error("Expected a pair");
  f.raw.splice(
    -2,
    2,
    { ...assistant, content: [{ type: "tool-call", id: `call-${id}`, name: "todowrite", input }] },
    {
      ...result,
      content: [
        {
          type: "tool-result",
          id: `call-${id}`,
          name: "todowrite",
          result: failed
            ? { type: "error", value: "Denied" }
            : { type: "text", value: "Todos updated" },
        },
      ],
    },
  );
  return id;
}

function output(messages: readonly RequestMessage[]) {
  return messages
    .flatMap(({ content }) => content.flatMap((part) => (part.type === "text" ? [part.text] : [])))
    .join("\n");
}

async function activate(f: ReturnType<typeof fixture>, units: string[], id: string) {
  f.assistant(bulk(5_000));
  await f.buffer(id, units, 10);
  f.advance(10 * MINUTE);
  f.user("Continue");
  return f.send();
}

test("B30/B40/B69: activation carries an omitted todo and passes the native reminder verbatim", async () => {
  const activeGoal = vi.fn(async () => "Verify & report");
  const f = fixture({ host: { activeGoal } });
  const kickoff = f.user(goal, "injected");
  const completed = todoCall(f, { todos });
  expect(activeGoal).not.toHaveBeenCalled();
  const reminder = { role: "user", content: [text(goal)] } satisfies RequestMessage;
  f.raw.push(reminder);
  const { messages: projected } = await activate(f, [kickoff, completed], "state");
  const after = output(projected);
  expect(projected).toContain(reminder);
  expect(after.split(goal)).toHaveLength(2);
  expect(after.match(/Publish the result/g)).toHaveLength(1);
  expect(after).toContain("Later goal messages and todowrite calls supersede this snapshot.");
  expect(projected.some(({ id }) => id === completed || id === kickoff)).toBe(false);
  expect(after).not.toMatch(/current-task|suggested-response/);
  const generate = requestEvent(f.raw);
  await f.generate(generate);
  expect(generate.messages).toEqual((await f.send()).messages);
});

test("B69/B70: wake-only safety accounts for a large todo snapshot carried by the prefix", async () => {
  const f = fixture({
    activation: parseActivationConfig({
      activationByAgent: { build: { pendingTokens: 100_000, atWakeOnly: true } },
    }),
    host: { activationModel: async () => ({ window: 128_000, ttl: 300_000 }) },
  });
  const content = `Preserve the large todo\n${bulk(60_000)}`;
  const todo = todoCall(f, { todos: [{ content, status: "pending" }] });
  f.assistant(bulk(3_000));
  await f.buffer("todo", [todo], 60_000);
  await f.send({ agent: "plan" as ReturnType<typeof requestEvent>["agent"] });
  expect((await f.store.read(SID)).section?.hostState?.todos?.[0]?.content).toBe(content);

  const history = f.assistant(bulk(70_000));
  await f.buffer("ready", [history], 70_000);
  const { messages } = await f.send();
  expect(messages.some(({ id }) => id === history)).toBe(false);
  expect(output(messages)).toContain("Preserve the large todo");
  expect(f.store.records(SID).at(-1)).toMatchObject({
    kind: "activation",
    trigger: "block",
    chunkIds: ["ready"],
  });
});

test("B69: a failed call cannot replace the snapshot and a successful clear refreshes at activation", async () => {
  const f = fixture();
  const old = todoCall(f, { todos });
  todoCall(f, { todos: [{ content: "Denied update", status: "pending" }] }, true);
  await activate(f, [old], "state");
  expect(output((await f.send()).messages)).toContain("Publish the result");
  const clear = todoCall(f, { todos: [] });
  expect(output((await f.send()).messages)).toContain("Publish the result");
  await activate(f, [clear], "cleared");
  const refreshed = output((await f.send()).messages);
  expect(refreshed).not.toContain("Publish the result");
  expect(refreshed).toContain('{"todos":[]}');
});

function skillCall(f: ReturnType<typeof fixture>, id: string, body: string, failed = false) {
  const unit = f.tool("Skill loaded");
  const assistant = f.raw.at(-2);
  const result = f.raw.at(-1);
  if (assistant?.role !== "assistant" || result?.role !== "tool")
    throw new Error("Expected a pair");
  f.raw.splice(
    -2,
    2,
    {
      ...assistant,
      content: [{ type: "tool-call", id: `call-${unit}`, name: "skill", input: { id } }],
    },
    {
      ...result,
      content: [
        {
          type: "tool-result",
          id: `call-${unit}`,
          name: "skill",
          result: failed
            ? { type: "error", value: "No such skill" }
            : { type: "text", value: body },
        },
      ],
    },
  );
  return unit;
}

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
/** How many tool results still sent raw hold `needle`. `output` leaves tool results out. */
const rawCount = (messages: readonly RequestMessage[], needle: string) =>
  count(
    JSON.stringify(messages.filter(({ role }) => role === "tool")),
    JSON.stringify(needle).slice(1, -1),
  );
const skillText = (id: string, words = 40) =>
  `<skill_content name="${id}">\n# Skill: ${id}\n${`Rule for ${id}. `.repeat(words)}\n</skill_content>`;

test("B73: a replaced skill load stays in model input word for word, exactly once", async () => {
  const f = fixture();
  const swarm = skillCall(f, "swarm", skillText("swarm"));
  const { messages } = await activate(f, [swarm], "skills");
  const after = output(messages);
  expect(messages.some(({ id }) => id === swarm)).toBe(false);
  expect(count(after, skillText("swarm"))).toBe(1);
  expect(after).toContain('<skill id="swarm">');
  expect(after).toContain("each one is still loaded");
  expect(after).not.toContain("<host-state>");
  expect((await f.store.read(SID)).section?.hostState?.skills).toEqual([
    { id: "swarm", text: skillText("swarm") },
  ]);

  // The block is part of the cached prefix. A later load must not rewrite it.
  const first = JSON.stringify(messages[0]);
  skillCall(f, "review", skillText("review"));
  const next = await f.send();
  expect(JSON.stringify(next.messages[0])).toBe(first);
  expect(output(next.messages)).not.toContain("# Skill: review");
  expect(rawCount(next.messages, skillText("review"))).toBe(1);
});

test("B73: a reload replaces the kept text, and a skill still raw is not kept twice", async () => {
  const f = fixture();
  const old = skillCall(f, "swarm", skillText("swarm"));
  const review = skillCall(f, "review", skillText("review"));
  await activate(f, [old, review], "first");
  const fresh = `${skillText("swarm")}\nRevised on disk.`;
  const reload = skillCall(f, "swarm", fresh);
  const raw = skillCall(f, "decide", skillText("decide"));
  const { messages } = await activate(f, [reload], "second");
  const after = output(messages);
  expect(count(after, "Revised on disk.")).toBe(1);
  expect(count(after, "# Skill: swarm")).toBe(1);
  expect(messages.some(({ id }) => id === raw)).toBe(true);
  expect(after).not.toContain("# Skill: decide");
  expect(rawCount(messages, skillText("decide"))).toBe(1);
  expect((await f.store.read(SID)).section?.hostState?.skills?.map(({ id }) => id)).toEqual([
    "review",
    "swarm",
  ]);
});

test("B73: over budget the oldest load ages out by name, and a reload brings it back", async () => {
  const f = fixture({ skillTokens: 700 });
  const names = ["swarm", "review", "decide"];
  const units = names.map((id) => skillCall(f, id, skillText(id, 60)));
  const { messages } = await activate(f, units, "first");
  const after = output(messages);
  expect(after).not.toContain("# Skill: swarm");
  expect(after).toContain("# Skill: review");
  expect(after).toContain("# Skill: decide");
  expect(after).toMatch(
    /text is not kept here: `swarm`\. Unless a skill's full text is still visible/,
  );
  expect((await f.store.read(SID)).section?.hostState?.agedSkills).toEqual(["swarm"]);

  const reload = skillCall(f, "swarm", skillText("swarm", 60));
  const second = output((await activate(f, [reload], "second")).messages);
  const state = (await f.store.read(SID)).section?.hostState;
  expect(state?.skills?.map(({ id }) => id)).toEqual(["decide", "swarm"]);
  expect(state?.agedSkills).toEqual(["review"]);
  expect(second).toContain("# Skill: swarm");
  expect(second).not.toContain("# Skill: review");
});

test("B73: a failed load keeps nothing, and a zero budget turns retention off", async () => {
  const f = fixture();
  const failed = skillCall(f, "missing", "No such skill", true);
  expect(output((await activate(f, [failed], "failed")).messages)).not.toContain("<loaded-skills>");
  expect((await f.store.read(SID)).section?.hostState).toBeUndefined();

  const off = fixture({ skillTokens: 0 });
  const swarm = skillCall(off, "swarm", skillText("swarm"));
  const after = output((await activate(off, [swarm], "off")).messages);
  expect(after).not.toContain("# Skill: swarm");
  expect(after).not.toContain("<loaded-skills>");
});

test("B73/B70: kept skill text counts toward the mid-turn safety limit", async () => {
  const f = fixture({
    skillTokens: 80_000,
    activation: parseActivationConfig({
      activationByAgent: { build: { pendingTokens: 100_000, atWakeOnly: true } },
    }),
    host: { activationModel: async () => ({ window: 128_000, ttl: 300_000 }) },
  });
  const big = skillCall(f, "kit", `# Skill: kit\n${bulk(60_000)}`);
  f.assistant(bulk(3_000));
  await f.buffer("skill", [big], 60_000);
  await f.send({ agent: "plan" as ReturnType<typeof requestEvent>["agent"] });
  expect((await f.store.read(SID)).section?.hostState?.skills?.[0]?.id).toBe("kit");

  const history = f.assistant(bulk(70_000));
  await f.buffer("ready", [history], 70_000);
  const { messages } = await f.send();
  expect(messages.some(({ id }) => id === history)).toBe(false);
  expect(f.store.records(SID).at(-1)).toMatchObject({ kind: "activation", trigger: "block" });
});

test("B73: skills whose load has left the request are carried as the oldest", () => {
  const f = fixture();
  const review = skillCall(f, "review", skillText("review"));
  const { entries } = transcriptTape(f.raw);
  const previous = {
    asOf: new Date(0).toISOString(),
    skills: [
      { id: "swarm", text: skillText("swarm") },
      { id: "review", text: "stale copy" },
    ],
    agedSkills: ["kit"],
  };
  const carried = captureHostState(entries, new Set([review]), 0, undefined, previous);
  expect(carried?.skills).toEqual([
    { id: "swarm", text: skillText("swarm") },
    { id: "review", text: skillText("review") },
  ]);
  expect(carried?.agedSkills).toEqual(["kit"]);
  const again = captureHostState(entries, new Set([review]), 0, undefined, carried);
  expect(again?.skills).toEqual(carried?.skills);
  expect(again?.agedSkills).toEqual(carried?.agedSkills);
  // Still raw: the model sees the load itself, so nothing is kept for it.
  expect(captureHostState(entries, new Set(), 0, undefined, previous)?.skills).toEqual([
    { id: "swarm", text: skillText("swarm") },
  ]);
});

test("B73: the newest loads that fit are kept whichever are raw, and a raw load is never named", () => {
  const f = fixture();
  const [a, b, c] = ["a", "b", "c"].map((id) => skillCall(f, id, skillText(id, 60)));
  const all = new Set([a, b, c].filter((id) => id !== undefined));
  const capture = (previous?: Parameters<typeof captureHostState>[4]) =>
    captureHostState(transcriptTape(f.raw).entries, all, 0, undefined, previous, { tokens: 700 });
  const first = capture();
  expect(first?.skills?.map(({ id }) => id)).toEqual(["b", "c"]);
  expect(first?.agedSkills).toEqual(["a"]);

  // A raw reload of a newer skill frees no room for the aged one.
  skillCall(f, "c", skillText("c", 60));
  const second = capture(first);
  expect(second?.skills?.map(({ id }) => id)).toEqual(["b"]);
  expect(second?.agedSkills).toEqual(["a"]);

  // Its own raw reload clears the notice, because the model sees the text again.
  skillCall(f, "a", skillText("a", 60));
  const third = capture(second);
  expect(third?.skills).toBeUndefined();
  expect(third?.agedSkills).toEqual(["b"]);

  // Newer text that shrinks makes room, and the next newest load comes back without a reload.
  skillCall(f, "c", skillText("c", 5));
  skillCall(f, "a", skillText("a", 5));
  const fourth = capture(third);
  expect(fourth?.skills?.map(({ id }) => id)).toEqual(["b"]);
  expect(fourth?.agedSkills).toBeUndefined();
});

test("B73/B39: a skill loaded in the tail a text checkpoint keeps survives the checkpoint", async () => {
  const rule = "UNIQUE_SKILL_RULE: keep the widgets blue.";
  const f = fixture({
    observer: {
      available: () => true,
      run: async () => ({
        observations: "Date: November 30, 2026\n- Earlier work happened.",
        observationTokens: 20,
      }),
    },
  });
  f.user(bulk(5_000));
  f.assistant(bulk(3_000));
  f.user("Continue the current task");
  skillCall(f, "blue", rule);
  const prepared = await f.compact("checkpoint");
  expect((await f.store.read(SID)).preparation?.hostState?.skills).toEqual([
    { id: "blue", text: rule },
  ]);
  f.finishCompaction("checkpoint", prepared?.metadata);
  // OpenCode flattens the kept tail into the checkpoint text. The load loses its identity.
  const checkpoint = f.raw[0];
  if (checkpoint?.role !== "user") throw new Error("Expected a checkpoint row");
  f.raw[0] = { ...checkpoint, content: [text(`Earlier conversation.\nKept tail:\n${rule}`)] };
  f.user("Continue after checkpoint");
  await f.send();
  await f.buffer("checkpoint-observed", ["checkpoint"], 500);
  f.assistant(bulk(5_000));
  f.advance(11 * MINUTE);
  f.user("Continue again");
  const after = output((await f.send()).messages);
  expect(count(after, rule)).toBe(1);
  expect(after).toContain('<skill id="blue">');
});

test("B73: skillTokens accepts a whole number from zero and ignores anything else", () => {
  const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  expect(parseSkillTokens({})).toBeUndefined();
  expect(parseSkillTokens({ skillTokens: 0 })).toBe(0);
  expect(parseSkillTokens({ skillTokens: 24_000 })).toBe(24_000);
  expect(write).not.toHaveBeenCalled();
  expect(parseSkillTokens({ skillTokens: -1 })).toBeUndefined();
  expect(parseSkillTokens({ skillTokens: "16000" })).toBeUndefined();
  expect(write).toHaveBeenCalledTimes(2);
  write.mockRestore();
});

test("B69: an omitted old goal cannot pull a different objective into model input", async () => {
  const f = fixture();
  const old = f.user(goal, "injected");
  const { entries } = transcriptTape(f.raw);
  expect(captureHostState(entries, new Set([old]), f.now, "New objective")).toBeUndefined();
  expect(captureHostState(entries, new Set([old]), f.now, "Verify & report")).toMatchObject({
    goal: "Verify & report",
  });
});

test("B34/B58/B69: day rollover records state once and restart restores that publication", async () => {
  const storage = memoryStorage();
  const f = fixture({ storage });
  const old = todoCall(f, { todos });
  const first = await activate(f, [old], "earlier");
  expect(output(first.messages)).toContain("Publish the result");
  todoCall(f, { todos: [{ content: "New visible todo", status: "pending" }] });
  f.assistant("Ready");
  const before = (await f.send()).messages[0];
  f.advance(20 * MINUTE);
  const generate = requestEvent(f.raw);
  await f.generate(generate);
  expect(generate.messages[0]).toEqual(before);
  expect(f.store.records(SID).filter(({ kind }) => kind === "day")).toHaveLength(0);
  const after = (await f.send()).messages[0];
  expect(JSON.stringify(after)).not.toContain("Publish the result");
  expect(f.store.records(SID).filter(({ kind }) => kind === "day")).toHaveLength(1);
  const restarted = fixture({ storage, clock: () => f.now });
  for (const [id, fact] of f.rows) restarted.rows.set(id, fact);
  expect((await restarted.send({ messages: f.raw })).messages[0]).toEqual(after);
  expect(restarted.store.records(SID).filter(({ kind }) => kind === "day")).toHaveLength(1);
});

test("B34/B69: a hook-only ID cannot anchor a rollover record", async () => {
  const f = fixture();
  const old = todoCall(f, { todos });
  const { messages } = await activate(f, [old], "earlier");
  f.advance(30 * MINUTE);
  const unknown = {
    role: "user",
    id: "hook-only",
    content: [text("Hook-only request")],
  } satisfies RequestMessage;
  const preview = await f.send({ messages: [...f.raw, unknown] });
  expect(preview.messages[0]).toEqual(messages[0]);
  expect(f.store.records(SID).filter(({ kind }) => kind === "day")).toHaveLength(0);
  const anchor = f.user("Durable request");
  await f.send();
  expect(f.store.records(SID).at(-1)).toMatchObject({ kind: "day", anchor });
});

test("B39/B55/B69: checkpoint publication across midnight keeps goal and todo through day rollover", async () => {
  let objective = "Verify & report";
  const f = fixture({
    host: { activeGoal: async () => objective },
    observer: {
      available: () => true,
      run: async () => ({ observations: "- Recorded earlier history", observationTokens: 100 }),
    },
  });
  f.user(`${goal}\n${bulk(3_000)}`, "injected");
  todoCall(f, { todos });
  f.assistant(bulk(5_000));
  f.user(bulk(2_100));
  const result = await f.compact("state-checkpoint");
  expect(result?.metadata?.omPreparation).toEqual(expect.any(String));
  f.finishCompaction("state-checkpoint", result?.metadata);
  f.advance(30 * MINUTE);
  f.user("Continue after midnight");
  const preview = requestEvent(f.raw);
  await f.generate(preview);
  const published = (await f.send()).messages;
  expect(preview.messages[0]).toEqual(published[0]);
  expect(output(published)).toContain(goal);
  expect(output(published)).toContain("Publish the result");
  f.advance(24 * 60 * MINUTE);
  const rollover = output((await f.send()).messages);
  expect(rollover).toContain(goal);
  expect(rollover).toContain("Publish the result");
  expect(f.store.records(SID).at(-1)).toMatchObject({
    kind: "day",
    hostState: { goal: objective, todos },
  });
  objective = "New objective";
  todoCall(f, { todos: [] });
  f.assistant();
  f.advance(24 * 60 * MINUTE);
  expect(output((await f.send()).messages)).not.toMatch(
    /Publish the result|Verify &amp; report|New objective/,
  );
});

test("B69: a published reflection refreshes the snapshot from the current transcript", async () => {
  const f = fixture({
    reflector: {
      available: () => true,
      run: async () => ({ observations: "Consolidated history", observationTokens: 10 }),
    },
  });
  const old = todoCall(f, { todos });
  await activate(f, [old], "earlier");
  todoCall(f, { todos: [{ content: "New visible todo", status: "pending" }] });
  const tail = f.assistant("Ready");
  await f.buffer("large", [tail], 10, 44_000);
  await f.store.commit({
    sessionId: SID,
    anchor: tail,
    at: f.now,
    change: {
      kind: "activate",
      chunkIds: ["large"],
      trigger: "threshold",
      visibleUnits: [],
      hostState: (await f.store.read(SID)).section?.hostState,
    },
  });
  const projected = (await f.send()).messages;
  expect(output(projected)).toContain("Consolidated history");
  expect(output(projected)).not.toContain("Publish the result");
  expect(f.store.records(SID).at(-1)).toMatchObject({ kind: "reflection" });
});

test("B19/B57: replay ignores legacy hint fields in v1 chunks and reflections without writing", async () => {
  const storage = memoryStorage();
  const f = fixture({ storage });
  const older = f.user("Earlier request");
  await activate(f, [older], "earlier");
  const anchor = f.raw.at(-1)?.id;
  if (!anchor) throw new Error("Expected an anchor");
  await f.store.commit({
    sessionId: SID,
    anchor,
    at: f.now,
    change: {
      kind: "reflect",
      visibleUnits: [],
      candidate: {
        id: "older-history",
        observations: "- Preserved reflection",
        observationTokens: 3,
        basis: { chunkIds: ["earlier"] },
      },
    },
  });
  const prefix = `om/v1/${SID}/r/`;
  for (const { key, value } of (await storage.scan({ prefix })).entries) {
    if (value && typeof value === "object" && "kind" in value)
      if (value.kind === "chunk" || value.kind === "reflection")
        await storage.set(key, { ...value, task: "Legacy task", suggestion: "Legacy suggestion" });
  }
  const stored = await storage.scan({ prefix });
  const restarted = fixture({ storage });
  const projected = output((await restarted.send({ messages: f.raw })).messages);
  expect(projected).toContain("Preserved reflection");
  expect(projected).not.toMatch(/Legacy (task|suggestion)/);
  expect(await storage.scan({ prefix })).toEqual(stored);
});
