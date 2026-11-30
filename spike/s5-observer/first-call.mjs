// F29 repro: on a freshly started server, do the first generate.text calls into a location fail with
// ModelNotFoundError after the catalog already lists the model? Records every response.
//   node spike/s5-observer/first-call.mjs
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { api, startServer } from "../lib/oc.mjs";

const base = path.join(homedir(), ".local/state/opencode-om/spikes/s5-first-call");
mkdirSync(base, { recursive: true });
const dir = mkdtempSync(path.join(base, "run-"));
const MODELS = [
  { providerID: "claude-agent", id: "haiku" },
  { providerID: "openai", id: "gpt-6.1-terra", variant: "medium" },
];
const server = await startServer({ dir, port: 47344, plugins: [] });
const log = [];
const call = async (label, model) => {
  const at = Date.now();
  try {
    const r = await api(server.url, "POST", "/api/experimental/generate/text", {
      prompt: "Reply OK",
      model,
    });
    log.push({ label, model, at, ok: true, text: r.data.text });
  } catch (error) {
    log.push({
      label,
      model,
      at,
      ok: false,
      error: String(error.stdout ?? error.message).slice(0, 300),
    });
  }
};
try {
  // Wait only for the catalog listing, as a client would.
  for (let i = 0; i < 120; i++) {
    const listed = await api(server.url, "GET", "/api/model?types=chat").catch(() => undefined);
    const have = new Set((listed?.data ?? []).map((m) => `${m.providerID}/${m.id}`));
    if (MODELS.every((m) => have.has(`${m.providerID}/${m.id}`))) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  log.push({ label: "catalog-ready", at: Date.now() });
  await Promise.all(MODELS.map((m) => call("first", m)));
  await Promise.all(MODELS.map((m) => call("second", m)));
} finally {
  server.stop();
}
writeFileSync(path.join(dir, "result.json"), `${JSON.stringify(log, null, 2)}\n`);
console.log(dir);
console.log(
  JSON.stringify(
    log.map((l) => ({
      label: l.label,
      model: l.model && `${l.model.providerID}/${l.model.id}`,
      ok: l.ok,
      err: l.error?.slice(0, 90),
    })),
  ),
);
