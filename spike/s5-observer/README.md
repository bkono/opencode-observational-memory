# S5: observer latency, prompt placement and calibration

## Questions

1. How fast are the candidate observer models on buffer-sized input?
2. Does the observer's prompt placement change output quality? This compares the system prompt folded into `generate.text`'s single prompt (D7) with a true system prompt (an Effect plugin's `session.generate`, F27).
3. How do OM's local token counts relate to what the provider bills, so the thresholds hold in provider tokens (lock B8)?

All inputs are the D9 seed heads (`spike/s1-placement`). Their facts are known (`truth.json` in each lane), so quality is scored mechanically. Evidence lives under `~/.local/state/opencode-om/spikes/`.

## Results

### Passing system, history and model to a plugin's `session.generate` (S5a, `passthrough.mjs`)

- **Promise plugin.** The adapter drops `history`, `system` and `model`. The call ran on the session's own model (`gpt-6.1-sol`), with the full history, OpenCode's agent system prompt and all tools. The codeword in the requested system prompt was never seen. This verifies F15 live.
- **Effect plugin.** `history: false` and `model` pass through: `gpt-6-luna` was used, with 1 message and 0 tools. But the built-in `optimize` and `identity` hooks run on `generate` requests and **replace `system[0]`**: the request carried OpenCode's agent prompt (2,826 chars) and model identity (76 chars), not the requested system. The observer only gets its system prompt back if a config-loaded plugin's own `generate` hook, which runs after the built-ins, restores it. A nonce in the prompt identifies OM's calls. With the restore, the answer used the requested system prompt and no history.
- Evidence: `s5a-passthrough/result.json` (last run is the Effect plugin with restore).

### Observer quality: folded against true system (`observer-ab.ts`)

The six seed heads (8k to 28k transcript tokens) went through each model under each placement, twice. Each output was scored against 17 known facts: the 3 standing rules, `PORT` and `RETRY_LIMIT`, and the 6 constants and 6 fixes. All 72 calls succeeded.

| Observer | Placement | n | Facts, mean of 17 | Min | Runs at 17/17 | p50 ms |
|---|---|---|---|---|---|---|
| `claude-agent/haiku` | folded | 12 | 17.00 | 17 | 12 | 12246 |
| `claude-agent/haiku` | system (withdrawn, see below) | 12 | 13.08 | 2 | 5 | 9841 |
| `openai/gpt-6-luna#medium` | folded | 12 | 14.42 | 5 | 2 | 12376 |
| `openai/gpt-6-luna#medium` | system | 12 | 12.83 | 3 | 2 | 10242 |
| `openai/gpt-6.1-terra#medium` | folded | 12 | 16.25 | 15 | 5 | 11131 |
| `openai/gpt-6.1-terra#medium` | system | 12 | 15.67 | 6 | 7 | 9952 |

- **The Haiku system row is withdrawn.** On `claude-agent`, a `generate` request is a branch whose system prompt comes from `options.claudeCodeInstructions`. The `claude-agent` instructions hook fills that on `generate` as well as `context` (`claude-agent/instructions.ts:20-33`, `claude-agent-language-model.ts:45-61`). The spike's restore only replaced `event.system`, so the observer prompt probably never reached Haiku. The codeword delivery check ran on OpenAI luna only.
- **openai observers.** Folded matched or beat the system path on mean facts: terra 16.25 against 15.67, luna 14.42 against 12.83. Both placements have low outliers:
  - folded luna fell to 5/17 once (`openai-3-openai_gpt-6-luna_medium-folded-1.json`: all six constants and fixes missing);
  - the system path fell to 3/17 (luna) and 6/17 (terra), and its outputs often drop Mastra's timestamped 🔴/✅ format for a generic bulleted summary (`quality/*-system-*.json`).

  Valid formatting and fact retention are different properties. Both are scored per run in `quality/`.
- This is the realistic system path (Effect `session.generate` plus hook restore, with session-attributed usage), not a pure role swap.
- **Answer: keep D7 (folded `generate.text`).** On openai observers the Effect path measured no better, and it needs an Effect plugin plus a hook that undoes OpenCode's system rewrite. Haiku through the Effect path was not validly measured.
- Evidence: `s5/run1/quality/`, `s5/run1/quality-table.md`.

### Latency on buffer-sized slices (`slices.ts`)

The heads were cut into 2k to 6k-token slices at line boundaries (20 slices). Each was observed once per model with the folded buffered prompt (no current-task or suggested-response extractors). All 60 calls parsed.

| Observer | n | p50 | p95 |
|---|---|---|---|
| `openai/gpt-6.1-terra#medium` | 20 | 5.7 s | 9.6 s |
| `openai/gpt-6-luna#medium` | 20 | 7.1 s | 10.2 s |
| `claude-agent/haiku` | 20 | 4.8 s | 7.9 s |

Evidence: `s5/slices1/slices.json`. Terra stays first in the chain, per Pi's accuracy evidence and the quality table above. Haiku is the fastest and was perfect on facts here, so it is a strong fallback.

### `generate.text` fails at first use of a location on a fresh server

On a freshly started server, the first `generate.text` calls fail with `ModelNotFoundError` even after `GET /api/model` lists the model. The second call succeeds. This was reproduced twice for both `claude-agent/haiku` and `openai/gpt-6.1-terra` (`first-call.mjs`; `s5-first-call/run-*/result.json`).

It first appeared as the first jobs of the quality and slice runs failing. `s5/run1/body-claude1.json` is one of those bodies; despite its name, it requests openai terra. Other providers and models were not tested.

OM must treat `ModelNotFoundError` from `generate.text` as transient: retry the same model before failing over, and never conclude that the model is gone. The spike harness now warms the location (`waitForModels` in `spike/lib/oc.mjs`).

### Calibration (`calibration.mjs`)

Every D9 trial's first request pairs a provider-measured prompt (`input + cache.read + cache.write` of the first step) with the local o200k count of the exact projected request in the plugin's context log. On openai the local count covers the system plus the messages. On `claude-agent` it covers the messages plus the `claudeCodeInstructions` OpenCode passes, because Claude Code supplies its own system prompt and tools.

| Primary model | Fit: measured = a + b × local | r² | n | Spread of measured/local (CV) |
|---|---|---|---|---|
| `openai/gpt-6.1-sol` | 3,247 + 0.924 × local | 0.999992 | 306 | 0.098 |
| `claude-agent/opus` | 9,727 + 1.298 × local | 0.99977 | 234 | 0.156 |

**Held-out check of the slope.** Within one trial, consecutive requests share the harness overhead. So Δprovider / Δlocal between steps measures the marginal cost with no intercept to fit. Pairs where local grew by at least 1,000 tokens:

| Primary model | n | Median | p10 to p90 |
|---|---|---|---|
| `openai/gpt-6.1-sol` | 185 | 0.907 | 0.906 to 0.908 |
| `claude-agent/opus` | 67 | 1.263 | 1.240 to 1.306 |

Evidence: `s1-d9/run1/calibration.json` (all 540 trials). Interpretation:

- The pooled fits are fixture evidence, not a universal law. On Claude the local sizes form two bands (9,071 to 9,212 and 26,404 to 27,362), so that fit is set by two clusters. Per-arm fits trade slope against intercept (off-only Claude slope 0.812).
- The step-to-step slope is tight and does not depend on the intercept.
- **One equation for OM:** estimate the marginal slope online as the median Δprovider / Δlocal over append-only consecutive steps, and scale the message thresholds by it.
- The values above are priors for these two models until production steps confirm them. Any single measured/local ratio, Pi's static 1.40 included, folds the harness overhead in and drifts with prompt size: measured/local had a coefficient of variation of 0.098 (openai) and 0.156 (Claude) across these fixtures. That is dispersion, not a measured prediction error of 1.40.
