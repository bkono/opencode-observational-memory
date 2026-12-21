import { estimateTokenCount } from "tokenx";
import { expect, test, vi } from "vitest";
import { chainFrom, ModelChain } from "../models.ts";
import { createObserver, type ObserveInput } from "../observer.ts";
import { createReflector, type ReflectInput } from "../reflector.ts";
import { parseObservationGroups, wrapInObservationGroup } from "../upstream/observation-groups.ts";

const terra = "openai/gpt-6.1-terra#medium";
const luna = "openai/gpt-6-luna#medium";
const options = { signal: new AbortController().signal };
const observation = (body: string) => `<observations>\n${body}\n</observations>`;
const concise = "* 🔴 (14:10) User needs an isolated database.";
const completion = "* ✅ (14:11) Verified the archive.";
const loop = `* 🟡 (14:12) Backup verification is still running and has not yet reported a result.
* 🟡 (14:13) The assistant checked the staging database connection.
* 🟢 (14:14) The database service returned a successful health check.
`.repeat(30);

function fixture(...outputs: string[]) {
  const generate = vi.fn<ConstructorParameters<typeof ModelChain>[0]["generate"]>();
  for (const text of outputs) generate.mockResolvedValueOnce({ text });
  const list = vi.fn(async () => [
    { providerID: "openai", id: "gpt-6.1-terra", variants: [{ id: "medium" }] },
    { providerID: "openai", id: "gpt-6-luna", variants: [{ id: "medium" }] },
  ]);
  const chain = new ModelChain({ chain: chainFrom(undefined), generate, list });
  return {
    observe: createObserver(chain).run,
    reflect: createReflector(chain).run,
    generate,
    list,
    prompts: () => generate.mock.calls.map(([{ prompt }]) => prompt),
  };
}

const observeInput: ObserveInput = {
  mode: "block",
  active: "",
  buffered: [],
  transcript: "User: Inspect the record.",
  priorTitle: "Existing session title",
};

const reflectInput: ReflectInput = {
  mode: "sync",
  observations: concise,
  targetTokens: 300,
};

const withHints = `${observation(concise)}
<current-task>Match the rows.</current-task>
<suggested-response>Compare the two input files.</suggested-response>
<thread-title>Reconcile records</thread-title>`;

test("B6: caps the observer's prior memory at 1000 tokens while keeping critical and completion lines", async () => {
  const f = fixture(observation(concise));
  const filler = Array.from({ length: 150 }, (_, i) => `* 🟢 (${i}) ${"old detail ".repeat(25)}`);
  await f.observe({
    ...observeInput,
    ...options,
    active: [concise, completion, ...filler].join("\n"),
  });
  const prompt = f.prompts()[0] ?? "";
  const prior = prompt.split("## Previous Observations\n\n")[1]?.split("\n\n---")[0] ?? "";
  expect(prior).toContain(concise);
  expect(prior).toContain(completion);
  expect(prior).toContain(filler.at(-1)?.trimEnd());
  expect(prior).not.toContain(filler[0]?.trimEnd());
  expect(prior).toMatch(/\[\d+ observations truncated here\]/);
  expect(estimateTokenCount(prior)).toBeLessThanOrEqual(1_000);
});

test("B18: only buffered observers see pending observations and their unit ranges", async () => {
  const f = fixture(observation(concise), observation(concise));
  const buffered = [wrapInObservationGroup(completion, "msg_first:msg_last", "pending")];
  await f.observe({ ...observeInput, ...options, active: concise, buffered, mode: "buffer" });
  await f.observe({ ...observeInput, ...options, active: concise, buffered, mode: "block" });
  const [during, block] = f.prompts();
  expect(during).toContain(concise);
  expect(during).toContain("--- BUFFERED (pending activation) ---");
  expect(during).toContain('<observation-group id="pending" range="msg_first:msg_last">');
  expect(during).toContain(completion);
  expect(block).toContain(concise);
  expect(block).not.toContain("msg_first:msg_last");
  expect(f.list).toHaveBeenCalledTimes(2);
});

test("B19: neither observer path requests or returns task and response hints", async () => {
  const f = fixture(withHints, withHints);
  const block = await f.observe({ ...observeInput, ...options });
  const buffer = await f.observe({ ...observeInput, ...options, mode: "buffer" });
  for (const prompt of f.prompts()) {
    expect(prompt).not.toMatch(/current-task|suggested-response/);
    expect(prompt).toContain(observeInput.priorTitle);
    expect(prompt).toContain("<thread-title>");
    expect(prompt).toContain("<observations>");
    expect(prompt).toContain("## New Message History to Observe");
    expect(prompt).toContain("Host <type>");
  }
  for (const result of [block, buffer]) {
    expect(result).toMatchObject({
      model: terra,
      observations: concise,
      title: "Reconcile records",
    });
    expect(result).not.toHaveProperty("task");
    expect(result).not.toHaveProperty("suggestion");
  }
});

test("B7: every observer request asks for one short line per delegated agent", async () => {
  const f = fixture(observation(concise), observation(concise));
  await f.observe({ ...observeInput, ...options });
  await f.observe({ ...observeInput, ...options, priorTitle: undefined });
  expect(f.prompts()).toHaveLength(2);
  for (const prompt of f.prompts()) {
    expect(prompt).toContain("one short line for each agent");
    expect(prompt).toContain("the paths it owns, copied exactly as written");
    expect(prompt).toContain("names or signatures one agent provides for another");
    expect(prompt).toContain("once for the batch");
  }
});

test("B43: the observer fails over on degenerate or empty parsed observations", async () => {
  for (const bad of [observation(loop), observation("")]) {
    const f = fixture(bad, observation(concise));
    expect(await f.observe({ ...observeInput, ...options })).toMatchObject({
      model: luna,
      observations: concise,
      attempts: [{ model: terra, kind: "unusable" }],
    });
  }
});

test("B19: neither reflection path requests or returns task and response hints", async () => {
  const f = fixture(withHints, withHints);
  const sync = await f.reflect({ ...reflectInput, ...options });
  const buffer = await f.reflect({ ...reflectInput, ...options, mode: "buffer" });
  for (const prompt of f.prompts()) {
    expect(prompt).not.toMatch(/current-task|suggested-response/);
    expect(prompt).toContain("<observations>");
  }
  for (const result of [sync, buffer]) {
    expect(result).toMatchObject({ model: terra, observations: concise });
    expect(result).not.toHaveProperty("task");
    expect(result).not.toHaveProperty("suggestion");
  }
});

test.each(["observe", "reflect"] as const)(
  "B19: %s discards retired sections before parsing fallback observations",
  async (port) => {
    const hintOnly = "<current-task>\n- Retired task\n</current-task>";
    const mixed = `${concise}\n<suggested-response>Retired response</suggested-response>`;
    const f = fixture(hintOnly, mixed);
    const result =
      port === "observe"
        ? await f.observe({ ...observeInput, ...options })
        : await f.reflect({ ...reflectInput, ...options });
    expect(result.observations).toBe(concise);
    expect(result.attempts).toContainEqual(expect.objectContaining({ kind: "unusable" }));
    expect(f.generate).toHaveBeenCalledTimes(2);
  },
);

test("B27: skips unusable reflection levels and takes the first compression below target", async () => {
  const f = fixture(observation(loop), observation(""), observation(concise));
  expect(await f.reflect({ ...reflectInput, ...options })).toMatchObject({
    level: 3,
    model: terra,
    observations: concise,
    attempts: [{ kind: "unusable" }, { kind: "unusable" }].map((data) =>
      expect.objectContaining(data),
    ),
  });
  expect(f.generate.mock.calls.map(([{ model }]) => model.id)).toEqual(
    Array(3).fill("gpt-6.1-terra"),
  );
});

test("B27: after four oversized levels reflection returns the smallest, not the last", async () => {
  const f = fixture(
    observation(`${concise}\n${completion}`),
    observation(concise),
    observation(`${completion}\n${concise}`),
    observation(`${concise}\n${completion}\n* 🟡 Keep both checkpoints.`),
  );
  expect(await f.reflect({ ...reflectInput, ...options, targetTokens: 1 })).toMatchObject({
    level: 2,
    observations: concise,
    observationTokens: estimateTokenCount(concise),
  });
  expect(f.generate).toHaveBeenCalledTimes(4);
});

test("B29: reflection reconciles group ranges from the source instead of trusting output range claims", async () => {
  const observations = [
    wrapInObservationGroup(concise, "msg_1:msg_2", "first"),
    wrapInObservationGroup(completion, "msg_3:msg_4", "second"),
  ].join("\n\n");
  const f = fixture(
    observation(
      `## Group \`first\`\n_range: \`wrong:wrong\`_\n\n${concise}\n\n## Group \`second\`\n\n${completion}`,
    ),
    observation(`${concise}\n${completion}`),
  );
  const grouped = await f.reflect({ ...reflectInput, ...options, observations });
  expect(parseObservationGroups(grouped.observations)).toMatchObject([
    { id: "first", range: "msg_1:msg_2", kind: "reflection" },
    { id: "second", range: "msg_3:msg_4", kind: "reflection" },
  ]);
  const flat = await f.reflect({ ...reflectInput, ...options, observations });
  expect(parseObservationGroups(flat.observations)).toMatchObject([
    { range: "msg_1:msg_4", kind: "reflection" },
  ]);
});
