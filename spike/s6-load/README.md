# S6. History load before the context hook

## Question

How much does reloading uncompacted history add to each tool continuation? Does OM need to trigger a compaction to bound that cost?

## Method

Run `node spike/s6-load/run.mjs` from the repo root with OpenCode v2.4.3 on `PATH`. The runner starts an isolated server on port 47333. OpenCode's built-in simulated provider returns scripted tool calls through the normal streaming runner. No live model or credentials are needed.

The fixture tool writes 50,000 ASCII bytes per large result, just under OpenCode's 50 KiB inline tool-output limit. `o200k_base` counts 10,000 tokens per result. Three sessions get 20, 100, or 200 results. Native automatic and background compaction are off so the probe can hold those windows open. The runner verifies the persisted result sizes and absence of compaction rows in SQLite after shutdown.

The context hook keeps the last two messages. If they contain a large fixture result, the hook replaces its text with a short placeholder and keeps the tool-call ID. For each timing sample, the fixture instead returns a five-byte marker. Both hook timestamps use the same server's monotonic clock, and the context hook checks that it received the matching tool-call ID.

After one warm-up per session, the runner takes seven samples per size and rotates the size order. The gap starts at `tool.hook("execute.after")` and ends at entry to the next context hook. It includes tool settlement, history load, and request preparation before the hook. It excludes the following provider request and is not a SQLite-only timing. The hook separately times `ctx.session.context({ sessionID })` immediately afterward. That API read sees a warm database and is not counted in the gap.

## Results

Evidence directory: `~/.local/state/opencode-om/spikes/s6/run-EuR7I2/`.

| Stored tool-text tokens | Stored bytes | Tool after to context p50 / p95 (ms) | `ctx.session.context` p50 / p95 (ms) |
| ---: | ---: | ---: | ---: |
| 200,000 | 1,000,000 | 3.16 / 7.91 | 0.86 / 1.54 |
| 1,000,000 | 5,000,000 | 5.55 / 7.34 | 2.81 / 3.09 |
| 2,000,000 | 10,000,000 | 9.62 / 13.18 | 5.47 / 15.32 |

- `results.json` has the sample counts, ranges, row counts, and the SQLite checks. With seven samples per size, nearest-rank p95 is the maximum.
- `hooks.jsonl` has every timing pair, tool-call ID, pre-projection message count, and kept message count. At 2M tokens, the hook saw 427 to 451 messages and kept two on each measured continuation.
- `provider.jsonl` records 384 simulated requests. The largest wire `messages` array was 14,360 serialized characters including system instructions. Requests containing the fixture text fail the run.
- `~/.local/state/opencode-om/spikes/s6/run-iFUgEX/results.json` reproduces the slope. Its gap medians were 3.12, 5.48, and 7.31 ms. Its `ctx.session.context` medians were 0.85, 2.84, and 5.39 ms.
- The initial 500 KB fixture was not usable. In `~/.local/state/opencode-om/spikes/s6/run-s8hxVM/`, `opencode.sqlite` contains a truncated inline preview and a saved-file pointer. `errors.log` records the unexpectedly large projected request. The final fixture stays below the inline limit rather than bypassing it.

## Answer

Do not require OM-triggered compaction for v1 on this evidence. From 200k to 2M stored tokens, the median tool-to-context gap rose by 4.19 to 6.45 ms across the two runs. The worse 2M p95 was 13.18 ms. That growth happens before projection, but does not justify forcing compaction and moving older recall onto the pre-compaction history path.

Keep native and manual compaction handling. Record raw window size and time before the context hook in production, and reconsider an OM-owned cap if long-lived sessions regularly exceed the measured range or the gap becomes material. Avoid fetching `ctx.session.context` on every step when the projected hook already has what OM needs. This test measured warm, local, synthetic-text sessions without concurrent load or media. It does not establish a ceiling for other workloads.
