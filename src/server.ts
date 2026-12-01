import { appendFileSync } from "node:fs";
import type { Plugin } from "@opencode/plugin";

type Definition = Plugin.Plugin;

export const PLUGIN_ID = "solvedbydev.observational-memory";

/** OPENCODE_OM_DISABLE=1 turns OM off without editing opencode.json (D6). */
export const disabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.OPENCODE_OM_DISABLE === "1" || env.OPENCODE_OM_DISABLE === "true";

const plugin: Definition = {
  id: PLUGIN_ID,
  async setup(ctx) {
    if (disabled()) return;
    const [{ attachProductionContext }, { createMemoryStore }] = await Promise.all([
      import("./plugin.ts"),
      import("./store.ts"),
    ]);
    const file = process.env.OPENCODE_OM_TRACE;
    const timeZone = ctx.options.timeZone;
    const om = await attachProductionContext(ctx, {
      store: createMemoryStore(),
      timeZone: typeof timeZone === "string" ? timeZone : undefined,
      trace: file ? (entry) => appendFileSync(file, `${JSON.stringify(entry)}\n`) : undefined,
    });
    return om.dispose;
  },
};

export default plugin;
