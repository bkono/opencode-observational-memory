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
  priorTask: "Restore the archive to staging.",
  priorSuggestion: "Confirm which staging database to use.",
  priorTitle: "Existing session title",
};

const reflectInput: ReflectInput = {
  mode: "sync",
  observations: concise,
  targetTokens: 300,
  priorTask: "Inspect the deploy.",
  priorSuggestion: "Check the staging logs.",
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

test("B19: the block observer gets all prior tags; buffer drops task and suggestion", async () => {
  const f = fixture(withHints, withHints);
  const block = await f.observe({ ...observeInput, ...options });
  const buffer = await f.observe({ ...observeInput, ...options, mode: "buffer" });
  const [syncPrompt, bufferPrompt] = f.prompts();
  expect(syncPrompt).toContain(`## Prior Thread Metadata`);
  expect(syncPrompt).toContain(`<current-task>\n${observeInput.priorTask}\n</current-task>`);
  expect(syncPrompt).toContain(
    `<suggested-response>\n${observeInput.priorSuggestion}\n</suggested-response>`,
  );
  expect(syncPrompt).toContain(`<thread-title>\n${observeInput.priorTitle}\n</thread-title>`);
  expect(syncPrompt).toContain("## New Message History to Observe");
  expect(syncPrompt).toContain("## Your Task");
  expect(syncPrompt).toContain("Host <type>");
  expect(bufferPrompt).not.toContain("<current-task>");
  expect(bufferPrompt).not.toContain("<suggested-response>");
  expect(bufferPrompt).not.toContain(observeInput.priorTask);
  expect(bufferPrompt).not.toContain(observeInput.priorSuggestion);
  expect(bufferPrompt).toContain("<thread-title>");
  expect(bufferPrompt).toContain("<observations>");
  expect(block).toMatchObject({
    model: terra,
    observations: concise,
    title: "Reconcile records",
    task: "Match the rows.",
    suggestion: "Compare the two input files.",
  });
  expect(buffer.task).toBeUndefined();
  expect(buffer.suggestion).toBeUndefined();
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

test("B19: only synchronous reflection requests and returns continuation hints", async () => {
  const f = fixture(withHints, withHints);
  const sync = await f.reflect({ ...reflectInput, ...options });
  const buffer = await f.reflect({ ...reflectInput, ...options, mode: "buffer" });
  const [syncPrompt, bufferPrompt] = f.prompts();
  expect(syncPrompt).toContain("## Prior Extracted Values");
  expect(syncPrompt).toContain(`<current-task>\n${reflectInput.priorTask}\n</current-task>`);
  expect(syncPrompt).toContain(
    `<suggested-response>\n${reflectInput.priorSuggestion}\n</suggested-response>`,
  );
  expect(bufferPrompt).not.toContain("<current-task>");
  expect(bufferPrompt).not.toContain("<suggested-response>");
  expect(bufferPrompt).toContain("<observations>");
  expect(sync).toMatchObject({
    task: "Match the rows.",
    suggestion: "Compare the two input files.",
  });
  expect(buffer.task).toBeUndefined();
  expect(buffer.suggestion).toBeUndefined();
});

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
