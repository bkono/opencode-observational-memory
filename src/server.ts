import { appendFileSync } from "node:fs";
import type { Plugin } from "@opencode/plugin";
import { OM_RPC } from "./rpc.ts";

type Definition = Plugin.Plugin;

export const PLUGIN_ID = OM_RPC.id;

/** OPENCODE_OM_DISABLE=1 turns OM off without editing opencode.json (D6). */
export const disabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.OPENCODE_OM_DISABLE === "1" || env.OPENCODE_OM_DISABLE === "true";

const plugin: Definition = {
  id: PLUGIN_ID,
  async setup(ctx) {
    const [{ attachContext, attachProductionContext }, { createStore }] = await Promise.all([
      import("./plugin.ts"),
      import("./store.ts"),
    ]);
    const file = process.env.OPENCODE_OM_TRACE;
    const timeZone = ctx.options.timeZone;
    const options = {
      store: createStore(ctx.storage),
      timeZone: typeof timeZone === "string" ? timeZone : undefined,
    };
    if (disabled()) return (await attachContext(ctx, { ...options, disabled: true })).dispose;
    const om = await attachProductionContext(ctx, {
      ...options,
      trace: file ? (entry) => appendFileSync(file, `${JSON.stringify(entry)}\n`) : undefined,
    });
    return om.dispose;
  },
};

export default plugin;
