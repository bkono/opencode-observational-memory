import type { Plugin } from "@opencode/plugin";

type Definition = Plugin.Plugin;

export const PLUGIN_ID = "solvedbydev.observational-memory";

/** OPENCODE_OM_DISABLE=1 turns OM off without editing opencode.json (D6). */
export const disabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.OPENCODE_OM_DISABLE === "1" || env.OPENCODE_OM_DISABLE === "true";

const plugin: Definition = {
  id: PLUGIN_ID,
  setup: () => {
    if (disabled()) return;
    // Phase 0: the engine is not built yet. The plugin loads and registers nothing.
  },
};

export default plugin;
