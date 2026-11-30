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
| `claude-agent/haiku` | system | 12 | 13.08 | 2 | 5 | 9841 |
| `openai/gpt-6-luna#medium` | folded | 12 | 14.42 | 5 | 2 | 12376 |
| `openai/gpt-6-luna#medium` | system | 12 | 12.83 | 3 | 2 | 10242 |
| `openai/gpt-6.1-terra#medium` | folded | 12 | 16.25 | 15 | 5 | 11131 |
| `openai/gpt-6.1-terra#medium` | system | 12 | 15.67 | 6 | 7 | 9952 |

- The folded prompt is as good or better for every model, and it has no collapses. The system path's low scores are format drift. The observer drops Mastra's timestamped 🔴/✅ observation format, writes a generic bulleted summary, and loses per-module detail (`quality/*-system-*.json`).
- This is the realistic system path (Effect `session.generate` plus hook restore, with session-attributed usage), not a pure role swap.
- **Answer: keep D7 (folded `generate.text`).** No change to the plan is needed. The Effect path adds complexity and measured worse.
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

The first `generate.text` calls into a location on a freshly started server fail with `ModelNotFoundError`, for every provider including `claude-agent`. This happens even after `GET /api/model` lists the model, and it happened in both runs. The identical request succeeds once the location has served one call. It was reproduced over raw HTTP (`s5/run1/body-claude1.json`, `repro-*.mts`).

OM must treat `ModelNotFoundError` from `generate.text` as transient: retry the same model before failing over, and never conclude that the model is gone. The spike harness now warms the location (`waitForModels` in `spike/lib/oc.mjs`).

### Calibration (`calibration.mjs`)

Every D9 trial's first request pairs a provider-measured prompt (`input + cache.read + cache.write` of the first step) with the local o200k count of the exact projected request in the plugin's context log. On openai the local count covers the system plus the messages. On `claude-agent` it covers the messages plus the `claudeCodeInstructions` OpenCode passes, because Claude Code supplies its own system prompt and tools.

| Primary model | Fit: measured = a + b × local | r² | n | Spread of measured/local (CV) |
|---|---|---|---|---|
| `openai/gpt-6.1-sol` | 3,245 + 0.924 × local | 1.000 | 79 | 0.097 |
| `claude-agent/opus` | 9,728 + 1.298 × local | 1.000 | 90 | 0.156 |

Evidence: `s1-d9/run1/calibration.json`. The relation is exactly linear, but its fixed intercept is large: OpenCode's tool schemas on openai, and Claude Code's system prompt and tools on `claude-agent`. A one-parameter ratio such as Pi's static 1.40 is off by 10% to 16% across this range. OM fits both parameters per model at runtime, which refines lock B8. Thresholds apply to OM's message tokens, so only the slope scales them. The intercept is reported but is not part of what OM can prune.
