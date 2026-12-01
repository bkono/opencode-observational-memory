import { gradeRecallRates } from "../grade/f.mjs";
import { gradeRule } from "../grade/rule.mjs";
import { CLAUDE, OPENAI } from "./preflight.mjs";
import { runLanePool } from "./server.mjs";

const h = (model, om, repeat) => ({
  kind: "H",
  id: `${model === OPENAI ? "openai" : "claude"}-${om}-${repeat}`,
  model,
  om,
});
const G = { kind: "G", id: "G" };

export function planWaves(mode) {
  const lat = { kind: "LAT", id: "LAT", smoke: mode === "smoke" };
  const lt = [
    { kind: "LT", id: "LT-openai", model: OPENAI },
    { kind: "LT", id: "LT-claude", model: CLAUDE },
  ];
  if (mode === "preflight") return [];
  if (mode === "lat") return [[{ ...lat, forceSynthetic: true }]];
  if (mode === "lt") return [lt];
  if (mode === "smoke")
    return [[lat], [G], [h(OPENAI, "off", 1), h(OPENAI, "on", 1), h(CLAUDE, "on", 1)]];
  const counts = [
    [OPENAI, "on", 6],
    [OPENAI, "off", 3],
    [CLAUDE, "on", 4],
    [CLAUDE, "off", 2],
  ];
  const pages = counts.flatMap(([model, om, count]) =>
    Array.from({ length: count }, (_, index) => h(model, om, index + 1)),
  );
  const rule = (name, model, trials) => ({ kind: "RULE", id: name, model, trials });
  return [
    [lat],
    [...lt, G],
    pages,
    [...[1, 2, 3].map((seed) => rule(`openai-${seed}`, OPENAI, 8)), rule("claude-1", CLAUDE, 6)],
  ];
}

export async function runWaves(preflight, waves, launch, checkpoint = () => {}) {
  if (!preflight.ok) return [];
  const outcomes = [];
  for (const wave of waves) {
    const jobs = new Map(wave.map((job) => [job.id, job]));
    const results = await runLanePool([...jobs.keys()], (id) => launch(jobs.get(id)));
    outcomes.push(...results);
    await checkpoint(results, outcomes);
    if (results.some(({ productCrash }) => productCrash)) break;
  }
  return outcomes;
}

export function gradeCampaign(outcomes) {
  const pages = outcomes.filter(({ lane }) => /^(openai|claude)-(on|off)-\d+$/.test(lane));
  const recalls = gradeRecallRates(
    pages.map(({ provider, om, recall }) => ({ provider, om, ok: recall?.ok })),
  );
  const rules = Object.fromEntries(
    [OPENAI, CLAUDE].map(({ providerID }) => {
      const trials = outcomes
        .filter(({ provider, trials }) => provider === providerID && trials)
        .flatMap(({ trials }) => trials)
        .filter(({ probe }) => probe === "P9");
      return [
        providerID,
        gradeRule({
          provider: providerID,
          on: trials.filter(({ arm }) => arm === "on").map(({ grade }) => grade),
          off: trials.filter(({ arm }) => arm === "off").map(({ grade }) => grade),
        }),
      ];
    }),
  );
  const invalidProviders = [
    ...new Set(
      pages
        .filter(({ om, status }) => om === "off" && status !== "passed")
        .map(({ provider }) => provider),
    ),
  ].filter(Boolean);
  return {
    recalls,
    rules,
    invalidProviders,
    ok:
      recalls.ok &&
      Object.values(rules).every(({ status }) => status !== "incomplete") &&
      !invalidProviders.length,
  };
}
