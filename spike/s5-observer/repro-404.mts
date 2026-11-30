import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { observerPrompt } from "../s1-placement/observe.ts";
const run = promisify(execFile);
const head = readFileSync(process.argv[2]!, "utf8");
const { system, user } = observerPrompt(head);
const body = JSON.stringify({ prompt: `${system}\n\n---\n\n${user}`, model: { providerID: "openai", id: "gpt-6.1-terra", variant: "medium" } });
try {
  const server = process.env.S5_SERVER ? ["--server", process.env.S5_SERVER] : [];
  const r = await run("opencode", ["api", ...server, "POST", "/api/experimental/generate/text", "-d", body], { maxBuffer: 1 << 26 });
  console.log("ok", r.stdout.slice(0, 200));
} catch (e: any) {
  console.log("stdout:", String(e.stdout).slice(0, 600)); console.log("stderr:", String(e.stderr).slice(0, 300));
}
