import { readFileSync, writeFileSync } from "node:fs";
import { observerPrompt } from "../s1-placement/observe.ts";
const { system, user } = observerPrompt(readFileSync(process.argv[2]!, "utf8"));
writeFileSync(process.argv[3]!, JSON.stringify({ prompt: `${system}\n\n---\n\n${user}`, model: { providerID: "openai", id: "gpt-6.1-terra", variant: "medium" } }));
