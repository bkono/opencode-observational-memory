import { appendFileSync } from "node:fs";
import type { Plugin } from "@opencode/plugin";
import { OM_RPC } from "./rpc.ts";

type Definition = Plugin.Plugin;

export const PLUGIN_ID = OM_RPC.id;

const MINIMUM_HOST_VERSION = "2.4.3";
const MINIMUM_HOST_CORE = MINIMUM_HOST_VERSION.split(".").map(Number);
const HOST_VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/;

function supportedHost(version: string | undefined): boolean {
  if (typeof version !== "string") return false;
  const match = HOST_VERSION.exec(version);
  if (!match || match[0] !== version) return false;
  const prerelease = match[4];
  if (prerelease?.split(".").some((part) => /^0\d+$/.test(part))) return false;
  for (const [index, minimum] of MINIMUM_HOST_CORE.entries()) {
    const part = Number(match[index + 1]);
    if (part !== minimum) return part > minimum;
  }
  return prerelease === undefined;
}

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
    const version = ctx.app?.version;
    if (!supportedHost(version)) {
      return (
        await attachContext(ctx, {
          ...options,
          unsupportedHost: `OM requires OpenCode ${MINIMUM_HOST_VERSION} or later; found ${version ?? "unknown"}.`,
        })
      ).dispose;
    }
    if (disabled()) return (await attachContext(ctx, { ...options, disabled: true })).dispose;
    const om = await attachProductionContext(ctx, {
      ...options,
      trace: file ? (entry) => appendFileSync(file, `${JSON.stringify(entry)}\n`) : undefined,
    });
    return om.dispose;
  },
};

export default plugin;
