import { z } from "zod";
import { type ActivationProfile, THRESHOLDS } from "./engine/index.ts";

export type ActivationPolicy =
  | { readonly enabled: false }
  | { readonly enabled: true; readonly profile?: ActivationProfile };

export interface ActivationConfig {
  resolve(agent: string | undefined): ActivationPolicy;
}

const profile = z.object({
  enabled: z.boolean().optional(),
  pendingTokens: z.int().min(THRESHOLDS.messageTokens).default(THRESHOLDS.messageTokens),
  atWakeOnly: z.boolean().default(false),
  midTurnTokens: z.int().min(THRESHOLDS.messageTokens).optional(),
});

export function parseActivationConfig(input: unknown): ActivationConfig {
  const raw =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  let enabled = true;
  if (raw.enabled !== undefined) {
    const parsed = z.boolean().safeParse(raw.enabled);
    if (parsed.success) enabled = parsed.data;
    else process.stderr.write("[opencode-om] ignored invalid enabled option\n");
  }
  const overrides = new Map<
    string,
    { readonly enabled?: boolean; readonly profile: ActivationProfile }
  >();
  const byAgent = raw.activationByAgent;
  if (byAgent && typeof byAgent === "object" && !Array.isArray(byAgent)) {
    for (const [agent, value] of Object.entries(byAgent)) {
      const parsed = profile.safeParse(value);
      if (
        !parsed.success ||
        (parsed.data.midTurnTokens !== undefined &&
          parsed.data.midTurnTokens < parsed.data.pendingTokens)
      ) {
        process.stderr.write(
          `[opencode-om] ignored invalid activation override for ${JSON.stringify(agent)}\n`,
        );
        continue;
      }
      const { enabled: agentEnabled, pendingTokens, atWakeOnly, midTurnTokens } = parsed.data;
      const configured =
        atWakeOnly || pendingTokens > THRESHOLDS.messageTokens || midTurnTokens !== undefined;
      if (agentEnabled === undefined && !configured) continue;
      overrides.set(agent, {
        ...(agentEnabled !== undefined && { enabled: agentEnabled }),
        profile: {
          pendingTokens,
          atWakeOnly,
          ...(midTurnTokens !== undefined && { midTurnTokens }),
        },
      });
    }
  }
  return {
    resolve(agent) {
      const override = agent === undefined ? undefined : overrides.get(agent);
      if (!(override?.enabled ?? enabled)) return { enabled: false };
      if (!override) return { enabled: true };
      const { atWakeOnly, pendingTokens, midTurnTokens } = override.profile;
      return atWakeOnly || pendingTokens > THRESHOLDS.messageTokens || midTurnTokens !== undefined
        ? { enabled: true, profile: override.profile }
        : { enabled: true };
    },
  };
}
