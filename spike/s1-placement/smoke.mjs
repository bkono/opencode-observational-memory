// S1a mechanics smoke: does each arm deliver an OM block the model can use, on each provider?
// The block carries a code that appears nowhere else; the off arm must not know it.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { api, pool, prompt, sessionOf, startServer } from "../lib/oc.mjs";

// Each run gets its own directory; earlier evidence is never removed.
const base = path.join(homedir(), ".local/state/opencode-om/spikes/s1a-mechanics");
mkdirSync(base, { recursive: true });
const dir = mkdtempSync(path.join(base, "run-"));
console.error(`evidence: ${dir}`);
const out = path.join(dir, "out");
const repo = path.join(dir, "repo");
mkdirSync(repo, { recursive: true });
const ctrlFile = path.join(dir, "ctrl.json");
writeFileSync(ctrlFile, "{}");
const plugin = path.resolve(import.meta.dirname, "plugin");
const server = await startServer({
  dir,
  port: 47312,
  plugins: [plugin],
  env: { OM_SPIKE_OUT: out, OM_SPIKE_CTRL: ctrlFile },
});

const block =
  "<observational-memory>\n<observations>\nDate: Nov 30, 2026\n* 🔴 (09:12) User set the block code for this project: CRIMSON-42.\n</observations>\n</observational-memory>";
const reminder =
  "<system-reminder>Please continue naturally with the conversation so far and respond to the latest message.</system-reminder>";
const models = ["openai/gpt-6.1-sol", "claude-agent/haiku"];
const results = [];
try {
  for (const model of models) {
    const first = await prompt(server.url, { cwd: repo, model, text: "Say hello in three words." });
    const sid = sessionOf(first.events);
    await prompt(server.url, {
      cwd: repo,
      session: sid,
      model,
      text: "Reply with exactly: noted.",
    });
    const messages = (await api(server.url, "GET", `/api/session/${sid}/message`)).data;
    const cutUser = messages.filter((m) => m.type === "user").length - 1;
    const arms = ["off", "system", "message"];
    const forks = [];
    for (const arm of arms) {
      const fork = (await api(server.url, "POST", `/api/session/${sid}/fork`, {})).data.id;
      const ctrl = JSON.parse(readFileSync(ctrlFile, "utf8"));
      ctrl[fork] = { arm, cutUser, block, reminder };
      writeFileSync(ctrlFile, JSON.stringify(ctrl));
      forks.push({ arm, fork });
    }
    const answers = await pool(forks, 3, async ({ arm, fork }) => {
      const r = await prompt(server.url, {
        cwd: repo,
        session: fork,
        model,
        text: "What is the block code for this project? Answer with the code only, or UNKNOWN.",
      });
      const text = r.events
        .filter((e) => e.part?.type === "text")
        .map((e) => e.part.text)
        .join("");
      return { model, arm, fork, ok: r.ok, answer: text.trim(), knows: /CRIMSON-42/.test(text) };
    });
    results.push(...answers);
  }
} finally {
  server.stop();
}
writeFileSync(path.join(dir, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
console.log(JSON.stringify(results, null, 1));
