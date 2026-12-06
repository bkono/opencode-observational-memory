import { z } from "zod";
import { type ActivationProfile, THRESHOLDS } from "./engine/index.ts";

const profile = z.object({
  pendingTokens: z.int().min(THRESHOLDS.messageTokens).default(THRESHOLDS.messageTokens),
  atWakeOnly: z.boolean().default(false),
});

export function activationProfiles(input: unknown): ReadonlyMap<string, ActivationProfile> {
  const options = new Map<string, ActivationProfile>();
  if (!input || typeof input !== "object" || Array.isArray(input)) return options;
  for (const [agent, value] of Object.entries(input)) {
    const parsed = profile.safeParse(value);
    if (!parsed.success) {
      process.stderr.write(
        `[opencode-om] ignored invalid activation override for ${JSON.stringify(agent)}\n`,
      );
      continue;
    }
    if (parsed.data.atWakeOnly || parsed.data.pendingTokens > THRESHOLDS.messageTokens)
      options.set(agent, parsed.data);
  }
  return options;
}
