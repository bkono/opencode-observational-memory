import assert from "node:assert/strict";
import { conversationTokens } from "../../src/engine/index.ts";
import { indexTranscript, transcriptTape } from "../../src/units.ts";

const steps = Array.from({ length: 12 }, (_, i) => {
  const id = `call-${i}`;
  const excerpt = Array.from(
    { length: 58 },
    (
      _,
      n,
    ) => `export async function findUnit_${i}_${n}(store: UnitStore, tenant: string, id: string) {
  const row = await store.get({ tenant, id });
  if (!row || !row.visible) return { status: 'missing' };
  return { status: 'ready', rows: row.children.map(({ key, label }) => ({ key, label })) };
}
`,
  ).join("\n");
  return [
    {
      id: `assistant-${i}`,
      role: "assistant",
      content: [{ type: "tool-call", name: "read", id, input: { index: i } }],
    },
    {
      role: "tool",
      content: [
        { type: "tool-result", name: "read", id, result: { type: "text", value: excerpt } },
      ],
    },
  ];
});
const tape = transcriptTape(steps.flat());
const facts = new Map();
const markers = new Map();
const timestamp = new Intl.DateTimeFormat("en-US", { timeZone: "UTC" });
const counts = { observedUnitIds: new Set(), memo: new Map() };
const samples = [];
for (const label of ["cold", "retry"]) {
  const cpuStart = process.threadCpuUsage();
  const started = performance.now();
  const { units } = indexTranscript(tape, facts, timestamp, markers, counts);
  const ms = performance.now() - started;
  const cpu = process.threadCpuUsage(cpuStart);
  const tokens = conversationTokens(units);
  assert.ok(tokens >= 59_800 && tokens <= 60_200, `unexpected fixture size ${tokens}`);
  assert.equal(units.length, 12);
  samples.push({ label, ms, cpuMs: (cpu.user + cpu.system) / 1_000, tokens });
}
console.log(JSON.stringify(samples));
