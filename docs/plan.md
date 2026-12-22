# Observational Memory for OpenCode v2: rebuild plan

**Status:** Phases 0 to 7 are done. Installation is next. Recall missed (f) on both providers and remains a documented v1 risk under P7-7.
**Repo:** `bkono/opencode-observational-memory` (to be reset, D1).
**Behavioral reference:** `bkono/sbd-pi-extensions` `packages/pi-om-extension` (Pi OM v2), itself a port of `@mastra/memory@1.41.0`.
**Target host:** OpenCode v2.4.3 (installed binary; source at tag `v2.4.3`, commit `4e517ca498`).
**Handoff:** `sbd-mastra-factory/docs/om-opencode-handoff.md`.

This file is the canonical plan; `docs/lock.md` is the behavior lock it builds to.

## Resume here

Phase 0 is done (2026-11-30): repo reset (D1), scaffold (D2), lock L2, `sqlite_fts` on both machines (D10), spikes S1 to S6 with results in §7.1 and D9 decided in §7.2.

Phases 1 and 2 are done. The engine decisions run in `src/engine/`, and the `context` hook projects memory without waiting for observation below the backstop. The phase-2 live smoke checks append-only projection and unchanged subagent requests.

Phase 3 is done. The plugin observes and reflects through `ctx.experimental.generate.text` when the chain has an available candidate. The phase 3 live lanes on v2.4.3 left three archived fixture sessions.

| Lane | Evidence in `run-vnhULK/summary.json` and per-lane `trace.jsonl` |
|---|---|
| L1 | `openai/gpt-6.1-terra#medium` wrote two chunks. The first successful observer call took 4.32 s, and hook call 5 activated memory. |
| L2 | Terra level 1 reflected the oldest 45 groups of a 40,098-token active seed. The committed 1,628-token reflection retains their span. Hook call 2 published it and changed the prefix once. |
| L3 | `omfail/broken` returned HTTP 500 exactly three times. The Promise adapter exposed `Generate.ProviderRequestError` with reason `provider`. The failover trace and chunk both name Terra. |

The longest non-blocking hook took 7.19 ms across the 11 measured hook calls. This is one run of the fixture, not a general hook latency estimate. The seed came from the S5 real observer responses, with dates shifted to fill the reflection band. No lane saw the cold-call `ModelNotFoundError` (F29).

Phase 4 adds durable anchored memory, history-first rewind, fork remapping, and `om_recall`. The v2.4.3 run `phase4/run-6t1gal` passed L1 to L9 and all three follow-up lanes. Each lane has a `summary.json`.

| Lane | Evidence |
|---|---|
| L4 | The same session projected the same block SHA across two server processes. Both reads had one buffered chunk. |
| L5 and L5b | The first block returned after revert. L5 wrote one event rewind. L5b wrote one history rewind before the delayed event, which then made no change. |
| L5c | The review-fix lane withholds the revert event and calls `/compact` before the next prompt. It expects the compaction hook to write one history rewind and the next prompt to use the first block. The lane failed on `2dc7f2b` in `phase4/run-B0kndB` and passed with the fix in `phase4/run-sNXFnb`. |
| L6 | The `before` fork matched the first source block and the full fork matched the second. The source block was unchanged. |
| L7 and L7b | B52 passed with full parity on both compacted forks. Each bound two units, retained one hidden indexed unit, and copied four records. L7b restored the earlier block with one rewind to the canonical checkpoint id. |
| L8 and L8b | Both replies returned receipt `5389` without rerunning the fixture. L8 recalled the omitted result in 5,916 bytes. L8b returned a 378-byte pointer and read the older history through Code Mode. |
| L9 | The enabled child request matched its raw request and had the same tool list as the OM-off child. Neither offered `om_recall`. |

The longest non-blocking hook in this run took 13.50 ms across 49 hooks. This is a fixture maximum, not an estimate for other sessions.

Phase 5 adds OM-owned text compaction and read-only `generate` projection. L10 resolves L4a. The triggering request survives as text in the retained tail, not as a separate user message. New writes keep record format v1.

| Lane | Evidence in `phase5/run-vLl6p1/` |
|---|---|
| L1 to L9 | Passed, including L5b, L5c, L7b, and L8b. |
| L10 | The manual checkpoint matched the preparation. Its actual retained text began at the first uncovered unit. One activation, zero summarizer sends. |
| L11 | The ceiling compaction and one overflow recovery each kept the first uncovered unit and published once. Zero summarizer sends. |
| L12 | A switch to the narrow model triggered a matched checkpoint and one publication. The Claude SDK caught up from the text checkpoint rather than reopening raw history. `fresh` is inferred from the new SDK transcript and the host source. Zero summarizer sends. |
| L13 | The delayed observer was interrupted. The host marked the row `aborted`. No completed checkpoint or activation appeared, and the next primary request's OM prefix did not change. |
| L14 | Probe only. The host reused one background preparation without invoking the hook again. The text tail started at the recorded row and one activation published. Zero summarizer sends. D14 still disables background precompute. |
| L15 | Direct `generate` virtually applied the preparation. Its history prefix matched the next primary request. Direct, goal, and warming calls used the same OM block and wrote zero memory keys. The next primary published once. Zero summarizer sends. |

The longest non-blocking hook took 11.09 ms in this v2.4.3 fixture run. The measurement covers the OM hook body, including its awaited host reads, but not the provider call.

Phase 6 adds the TUI status footer and `/om`. The status RPC reports stored memory before the first hook, then publishes full snapshots. After a move, a cold read inspects the log without advancing the hook's reload cursor. `/om observations` shows the active text used by request projection. Disabled OM still answers the RPC but registers no OM hooks or tools (L11).

The v2.4.3 run `phase6/run-3kN6bH/summary.json` passed all 21 live lanes at a cap of four on `49622d6`. The smoke run `phase2/run-cCkm1z/` confirmed unchanged provider requests and a `paused: disabled` RPC response.

| Lane | Evidence |
|---|---|
| L16 | `L16/rpc.json` records null pending tokens before the first hook. Buffering, Terra fallback, and active memory appear in that order. The last of 10 events equals the final status with 235 active tokens. A child gets `null`, and a different directory gets `wrong_location`. |
| L17 | `L17/` holds drive captures of the footer before and after live updates, the report, and active observations. The footer starts at `OM –/30.0k`, changes to 36 pending tokens with 13 memory tokens, and truncates the fallback warning at 60 columns. |

Phases 0 to 7 are done. OM is installed on the Mac as a separate plugin entry (D11, I-1 to I-3). agfly-1 is not installed.

Phase 7 finished all waves on `8109c2d` (§8). The two LT reruns published a reflection each and their saved snapshots reproduced all 14 grades offline. Recall missed on both providers and remains a v1 risk (P7-7). Defer the row-fact redesign until real usage shows sessions with large attachments (P7-8).

Earlier S1 mechanics coverage is recorded in §7.1. Phase 7 rule and latency measurements are in §8, with their limits in §11.

## 1. Goal and done-predicate

Rebuild OM as a native OpenCode v2 server plugin with behavioral parity to Pi OM v2. Parity means behavior, not implementation. Nothing from the old repo is reused. No shared library with Pi, no cross-harness abstraction.

**Done when** all of the following are shown by captured evidence on OpenCode v2.4.x, in a primary session on `claude-agent` and one on `openai` (Codex), running a scripted long task past at least two activations and one reflection:

- (a) Requests between activations are append-only extensions of the previous request (captured provider bodies on `openai`; native-session sync decisions on `claude-agent`).
- (b) No observer or reflector call is awaited by a primary step below the blocking backstop (hook latency trace).
- (c) While OM is healthy, a compaction uses OM's text result and sends no host summarizer request (event log and transport capture). Internal OM failure leaves the host summarizer available (P5-4).
- (d) Subagent sessions are byte-identical with OM on and off, and have no `om_recall` tool.
- (e) Fork and revert produce the memory state of the fork point or revert point (state dump plus a recall answer).
- (f) `om_recall` answers a pruned-detail question with zero re-reads of the source file.
- (g) Observer and reflector run on subscription auth, and a forced model failure fails over to the next candidate, visibly.
- (h) The task outcome matches OM-off on the Pi 42-page fixture within Pi v2's measured band (terra observer: 100/100, 0 duplicate reads).

Plus a fresh-eyes review and an independent verifier verdict tied to the commit.

## 2. Decision ledger

| # | Decision | Rejected alternative | Undo cost |
|---|---|---|---|
| D1 | Reset the repo: tag current history `legacy/v0.2.1` at `e415606`, delete the stale remote branches `feat/adjust-om-to-agent-turn` and `feat/per-agent`, replace `main` with a fresh orphan root commit, force-push. Nothing from the old code is reused. Approved by Bryan. | A new repo. | One push restores `main` from the tag. |
| D2 | Package `@solvedbydev/opencode-observational-memory`, version 1.0.0. No migration: existing sessions start with empty memory. Approved. | A new package name. | Rename later. |
| D3 | OM state lives in the plugin's `ctx.storage` KV, keyed by session. Accepted cost: `opencode export`/import of a session does not carry OM state. Approved. | Session metadata (inherited whole by children and forks, replaced whole on update); synthetic messages (model-visible). | Migration if moved. |
| D4 | No raw-transcript replica. `om_recall` reads the host's own history (§6.6). Raw history is the host's SQLite rows, which compaction never deletes. Revised after Bryan's question on 2026-11-30; replaces the replica proposed in the first plan. | A replica of observed messages in `ctx.storage` (duplicates host storage, grows without bound). | Add the replica later if recall coverage proves insufficient. |
| D5 | OM owns compaction through `session.hook("compaction")` `result`, including manual `/compact`, overflow and background precompute. Approved. | `compaction.auto: false` (also disables overflow recovery, `compaction.ts:311-312`). | Remove the hook. |
| D6 | Configuration: one plugin option `model` (a model ref or list, placed first in the chain) plus env `OPENCODE_OM_DISABLE=1`. No other knobs. Approved. | Pi's no-config stance (D4 there), or a full threshold config. | Add options later. |
| D7 | Observer and reflector run through `ctx.experimental.generate.text` (stateless, no session hooks, host auth). The system prompt is folded into the prompt string. Default chain: `openai/gpt-6.1-terra#medium`, `openai/gpt-6-luna#medium`, `openai/gpt-5.6-luna`, `claude-agent/haiku`. Each kept only if available. Zen (`opencode/*`, per-token billing) is excluded from auto. | `session.generate` from a promise plugin (the adapter strips `history`, `system`, `model`). An Effect plugin can pass them (F27), at the cost of an untyped field and session-attributed usage; S5 measures whether a true system prompt changes observer quality, and D7 is revisited only on that evidence. | Swap the call site. |
| D8 | Live tests: `claude-agent` is a first-class primary target because that is how Bryan uses Claude. Spike S1 runs on `claude-agent` and on `openai/gpt-6.1-sol`. The direct `anthropic` API provider is not configured and is out of scope until it is. Approved in principle by Bryan (2026-11-30). | Testing only the Anthropic Messages API path. | n/a |

Decisions open for later, each with a recommendation, are in §10.

## 3. Verified facts

Paths are relative to `packages/` in the v2.4.3 source unless noted. **R** = read this session, **I** = reported by an investigator with citations, **L** = live probe on Bryan's Mac.

| # | Fact | Evidence |
|---|---|---|
| F1 | `session.hook("context")` runs once per provider call of a primary step, retries and continuations included. Payload: `sessionID`, `agent`, `model`, mutable `system`, `messages`, `options`, `tools`. The hook may replace `messages` outright. | R `core/src/session/model-request.ts:292-352,457-466`; I `runner/llm.ts:251-261` |
| F2 | After the hook, only metadata stripping, unsupported-media replacement and image bounding run. Nothing checks tool pairing or reasoning. | R `model-request.ts:337-347` |
| F3 | Hooks run sequentially in registration order: built-in `pre` (includes `ProviderPlugins`, goal, identity, optimize, warming), then SDK and instance plugins, then config-loaded packages (OM), then built-in `post`. OM's `context` hook runs after every built-in `context` hook. | R `core/src/plugin/internal.ts:210-283`, `supervisor.ts:90-100,146-151` |
| F4 | A hook that throws fails the step. | I `core/src/plugin/hooks.ts:23-26,88-95` |
| F5 | Each step loads every stored row since the last completed compaction from SQLite. | R `core/src/session/history.ts:195-215` |
| F6 | Stored message `metadata` is visible to hooks on the message with the same id and is stripped before the provider request. User and assistant messages carry the stored id; tool results do not (pair by tool-call id); instruction-update `system` messages and the goal reminder carry no id. | R `model-request.ts:127-132,337-342`; I `runner/to-llm-message.ts:220-281`, `plugin/goal.ts:222-239` |
| F7 | Cache breakpoints (Anthropic-style routes): last tool, first and last system part, last message. OpenAI gets none; its WebSocket continuation sends a full request when the head changes. `promptCacheKey` is per session. | I `ai/src/.../cache-policy.ts:28-35,217-229`, `open-responses-continuation.ts:106-161`; R `model-request.ts:334-335` |
| F8 | Compaction fires when the estimate reaches the ceiling (window minus max(15%, 16k) by default). The estimate anchors on the latest same-provider error-free assistant message with measured usage, plus a chars/4 estimate of messages after it. **With no anchor, it estimates the full raw transcript.** Background precompute starts within 60k of the ceiling. | R `core/src/session/compaction.ts:466-475,1178-1217`; I `:357-426` |
| F9 | The `compaction` hook may set `result {summary, native?, metadata?, tokens?}`; the summarizer call is skipped. Hook `metadata` is merged after the native `keepID`, so `metadata.keepID` overrides it. Background precompute goes through the same path. | R `compaction.ts:580,665,904-916` |
| F10 | After compaction, history starts at the compaction row; the kept tail (from `keepID`) is rendered as text in the checkpoint. Raw rows stay in the DB. | R `history.ts:202-280` |
| F11 | Fork copies settled rows with new ids `${forkEventID}_${seq}`, same `seq`, same tool `call_id`. The `fork` hook gets only the new `sessionID`; `session.get` exposes `fork.sessionID` and the boundary; the `session.forked` event carries `parentID` and `boundary`. | I `core/src/session/projector.ts:163-235`; R `schema/src/session-event.ts:190-209` |
| F12 | Revert is staged, then hard-deletes rows with `seq >= boundary` on commit. No hook; event `session.revert.committed {to}`. | R `schema/src/session-event.ts:651-662`; I `projector.ts:1150-1181` |
| F13 | `ctx.experimental.generate.text({prompt, model})` is stateless, runs no session hooks, resolves host auth (OAuth included), and folds a stream internally. `model` is a `Model.Ref` object `{providerID, id, variant?}`. | R `core/src/generate.ts:151-189`, `protocol/src/groups/generate.ts:26-35`, `schema/src/model.ts:20-40` |
| F14 | Live: `generate.text` on Codex subscription, `openai/gpt-6.1-terra#medium` 2.75s and `openai/gpt-6-luna` 1.47s; on Claude subscription, `claude-agent/haiku` 2.16s. Trivial prompts. | L (2026-11-30, `opencode api POST /api/experimental/generate/text`) |
| F15 | The promise adapter decodes `session.generate` input against `{prompt}`, so `history`, `system`, `model` are unreachable from a promise plugin even though core supports them. **Verified live (S5a):** the call ran on the session's model with full history and OpenCode's agent prompt. | R `plugin/src/promise/adapter.ts:299-320`, `protocol/src/groups/session.ts:709-711`, `core/src/session/generate.ts:41-51`; L `spikes/s5a-passthrough` |
| F16 | `ctx.storage` is `get`/`set`/`remove`/`scan` over JSON values in a global SQLite KV, namespaced per plugin. No compare-and-set. | R `plugin/src/promise/storage.ts`; I `core/src/plugin/host.ts:683-707`, `core/src/kv.ts:92` |
| F17 | `ctx.session.context({sessionID})` returns messages after the last compaction, with tool calls and reasoning. Full-history endpoints (`session.messages`, `log`, `export`) are not on the plugin ctx. | I `protocol/src/groups/session.ts:577-585`, `promise/adapter.ts:680-717` |
| F18 | Native `opencode.session.search` and `opencode.session.read` tools read raw history including before compaction ("Read messages from one session, including history from before compaction"). Code-mode tools, registered only when flag `sqlite_fts` is on. Flags are off in release builds unless named in `experimental.<key>` or `OPENCODE_FLAGS`. Bryan's configs set only `experimental.todo`. | R `core/src/tool/plugin/session-search.ts:55-94`, `schema/src/config/flag.ts:7-34`, both `opencode.json` files |
| F19 | Subagent sessions have `parentID`; forks have `fork` and no `parentID`. Hook payloads lack `parentID`; read it with `ctx.session.get`. | I `core/src/plugin/host.ts:595-600`, `schema/src/session.ts:33-38`, `goal.ts:274` |
| F20 | `claude-agent` is **stateful**. It resumes a native Claude Code session and syncs by fingerprinting OpenCode's prompt groups (system and reasoning excluded) against a saved checkpoint record. Append-only prompt: `continue`, only new messages are sent. Head changed: `fresh` (no group matches) or `changed` (forks the native session at the last safe checkpoint). Unseen history is replayed as a `<conversation-checkpoint>` text block. | R `core/src/plugin/provider/claude-agent/sync/decide.ts`, `sync/fingerprint.ts`, `sync/catch-up.ts`, `claude/sessions.ts:400-450` |
| F21 | `claude-agent` ignores OpenCode system parts for primary requests except through `options.claudeCodeInstructions`, which its own `pre` hook fills from `event.system` before OM runs. A system part OM appends would be dropped. A change in the system text changes the process launch key: the process restarts and resumes the same native session. | R `claude-agent/instructions.ts:20-54`, `language-model/claude-agent-language-model.ts:45-61`, `language-model/system-prompt.ts`, `claude/sessions.ts:77-78,400-406` |
| F22 | On `claude-agent`, `generate` and `compaction` requests are branches that copy the source session's native transcript and reuse its prompt. | R `claude-agent-language-model.ts:51-58` |
| F23 | Native goal judge and cache warming use `session.generate` with history, so they fire the `generate` hook and carry the raw transcript unless shaped. | I `plugin/goal.ts:123`, `plugin/warming.ts:113-114,133-178` |
| F24 | Server plugins have no UI API. Status reaches clients through `ctx.rpc` plus a `./tui` plugin entry (footer slot, toasts) and a `./gui-experimental` bundle (desktop). No iOS client source in the tree. | I `plugin/goal.ts:47-59`, `tui/context.ts:276-287,497-546`, `protocol/src/groups/plugin.ts:38` |
| F25 | `experimental.idle` hook fires before the session goes idle after model work (not after interrupt, failure or manual compaction). Step and execution ends are events: `session.step.ended`, `session.execution.succeeded`. | I `plugin/src/effect/session.ts:190-205`, `schema/src/session-event.ts` |
| F26 | One plugin instance per location per server; storage and bus are global. | I `core/src/plugin.ts:315-320`, `bus.ts:208`, `kv.ts:92` |
| F27 | **Correction (2026-11-30):** the CLI resolves a plugin's `effect` and `@opencode/plugin` imports to the host's own module instances, so an Effect plugin shares the host runtime. An Effect plugin's `ctx.session.generate` reaches core `SessionGenerate` with `history:false`, `system` and `model` passed through (untyped). This path fires the `generate` hook and adds usage to the session. The earlier "no module aliasing" note was an investigator inference and is wrong. **Live (S5a):** `history:false` and `model` pass through, but the built-in `optimize` and `identity` hooks replace `system[0]` on `generate` requests; only a config-loaded plugin's own `generate` hook (it runs after the built-ins) can restore the intended system. | R `packages/plugin/README.md` (Packaging And Runtime `effect`), `core/src/session.ts:514-518`, `core/src/session/generate.ts:41-51` |
| F28 | OpenCode's runtime is Bun 1.4.4 and loads TypeScript plugin sources directly; a local directory plugin resolves `exports["./server"]`. | R binary strings; `packages/plugin/src/host.ts:24-66` |
| F29 | On a freshly started server the first `generate.text` call fails with `ModelNotFoundError` even after `GET /api/model` lists the model; the second call succeeds. Reproduced twice each for `claude-agent/haiku` and `openai/gpt-6.1-terra`; other models untested. | L S5 (`spike/s5-observer/first-call.mjs`, `s5-first-call/run-*`) |
| F30 | Provider-measured prompt tokens against OM's local o200k count of the projected request (540 D9 trials): pooled affine fits `openai/gpt-6.1-sol` 3,247 + 0.924 × local (n 306, r² 0.999992) and `claude-agent/opus` 9,727 + 1.298 × local over messages plus `claudeCodeInstructions` (n 234, r² 0.99977; two size bands, so the fit rests on two clusters). Held-out step-to-step marginal slope, which needs no intercept: openai median 0.907 (n 185, p10–p90 0.906–0.908), Claude median 1.263 (n 67, 1.240–1.306). Fixture values, priors only. | L S5 calibration (`spike/s5-observer/README.md`) |
| F31 | Fork message ids are `msg_<forkEventID without evt_>_<seq>`; the suffix is the SQLite `seq`, not the list index. **The source rows' `seq` was read with direct SQL in the probe; no released plugin API exposes it.** Forks copy settled rows (not unfinished assistants, running shells or running compactions), including rows before a compaction checkpoint, which the plugin's windowed context then cannot see. The fork notice is queued and delivered on first wake as a `synthetic` row; a nested fork copies it under an ordinary id. | L S4 (`spike/s4-fork-revert/README.md`) |
| F32 | Bus events reach every location's plugin instance: one `session.revert.committed` was delivered to the owner and to a second location. The commit event carries no location. Revert commit deletes the boundary row and every later row; stage and clear delete nothing. | L S4 |
| F33 | A compaction `result` with `metadata.keepID` is honored for manual, automatic and background-precompute compaction: one checkpoint, zero summarizer sends, no repeat. The kept tail, including an automatic trigger's own request, is rendered as text inside one checkpoint user message. Background precompute's hook sees only an earlier prefix and is not re-run at commit. Compaction folds a pending instruction update into the standalone instruction part. | L S2 (`spike/s2-compaction/README.md`) |
| F34 | `ctx.storage`: p95 set 0.10 to 0.17 ms at 20 KiB, 0.44 to 0.50 ms at 200 KiB, round trips to 64 MiB, survives restart; scans page at 100 (max 1,000) with an exclusive `after` cursor. | L S3 (`spike/s3-storage/README.md`) |
| F35 | Tool completion to the next `context` hook grows from about 3 ms (200k stored tokens) to 7 to 10 ms p50, 13 ms p95 (2M); `ctx.session.context` 0.9 to 5.5 ms. | L S6 (`spike/s6-load/README.md`) |
| F36 | OpenCode v2.4.3 assigns each step a new assistant id and settles tool results before the step ends. In-place replacement of settled assistant content is replay-only for older releases. Revert deletes rows and fork copies them under new ids (F11, F12). Pruning is disabled. Rendering a settled row can still change with the request model. The host replays `providerMetadata` for text, reasoning, tool calls, and local tool results only on the original provider and model. Hosted tool-result metadata needs only the original provider. | R `core/src/session/runner/llm.ts:245`, `core/src/session/runner/step.ts:185-192,290-320`, `schema/src/session-event.ts:147-158`, `core/src/config/normalize.ts:396`, `core/src/session/runner/to-llm-message.ts:148-222` |
| F37 | B20 uses stored row kinds, not inbox item kinds or `<background-result>` tags. No `inbox` or `background-result` row kind reaches the hook. A shell or subagent completion is `synthetic`. OM labels synthetic rows with the description or, if absent, `metadata.source`. Skill rows use the skill name. Location changes, user shell rows, and compactions have their own transcript labels. | R `schema/src/session-message.ts`, `core/src/session/runner/to-llm-message.ts:247-331`, `core/src/session/subagent-completion.ts:84-94`, `core/src/shell/result.ts:76-97` |
| F38 | `prompt` and `compact` commit a staged revert before admitting work. The commit deletes the boundary row and later rows inside the durable event transaction. Promise subscribers receive the event afterward. The next context hook cannot rely on a subscriber having run, but it can use the updated history. | R `core/src/session/session.ts:177-183,275`, `core/src/session/projector.ts:1150-1166`, `core/src/bus.ts:410-418,484-490,510-522` |
| F39 | The Promise `ctx.session.get` response exposes only `location.directory`, not `workspaceID`. The revert event's data has only the session id and boundary. Its optional envelope `location` can include the workspace id. OM uses the envelope to match the location and then checks the session directory. A commit without an envelope location relies on history reconciliation. | R `protocol/src/groups/session.ts:48-51,277-279`, `client/src/promise/generated/types.ts:1761-1769`, `core/src/plugin.ts:85-89`, `core/src/bus.ts:528-541` |
| F40 | The host awaits the fork hook after projecting the copied rows and before returning the fork. The hook gets only the new session id. `ctx.session.get` supplies the source session id and the inclusive `through` or exclusive `before` boundary. Copies retain their type and creation time. | R `core/src/session.ts:359-412`, `core/src/session/projector.ts:141-166,199-233`, `plugin/src/promise/session.ts:207-209` |
| F41 | `experimental.sqlite_fts` registers `opencode.session.read` and `opencode.session.search` in Code Mode. If the agent cannot use `execute`, the registry exposes `opencode_session_read` and `opencode_session_search` as direct tools. `read` includes the anchor with `around`, excludes it with `after`, and returns at most 50 messages. | R `core/src/tool/plugin/session-search.ts:35-89`, `core/src/tool.ts:348-369`, `core/src/tool/runtime.ts:311-319`, `core/src/session/search.ts:334-392` |
| F42 | The latest history read starts at the checkpoint and does not expose row sequence numbers. Model-visible history can suppress a contentless assistant or replay either retained messages or a checkpoint message. OM uses stored row facts when comparing windows and does not assign fingerprints to replayed messages without a row. | R `core/src/session/store.ts:206`, `core/src/session/history.ts:193-227,282-288`, `core/src/session/runner/to-llm-message.ts:214-226,294-307` |
| F43 | The Promise adapter awaits function cleanup. It normalizes tool results before `execute.after`, so that hook can receive an array of text parts even when the Promise tool returned a string. | R `plugin/src/promise/adapter.ts:724-728`, `core/src/tool.ts:200-224`, `core/src/tool/runtime.ts` |
| F44 | The public message list defaults to newest first. The live grader requests `order=asc` before selecting the last assistant response. | R `protocol/src/groups/message.ts:20-43`, `core/src/session/store.ts:110-132` |
| F45 | On v2.4.3 the normal prompt-after-revert lane used the event. Holding that event for five seconds caused the hook to rewind from history instead. Both restored the earlier block and wrote one rewind. A compacted fork copied memory behind the checkpoint without host row sequences or database access from the plugin. | L `phase4/run-6t1gal/L5/`, `L5b/`, `L7/`, `L7b/` |
| F46 | Manual `/compact` commits a staged revert, then runs the `compaction` hook without a `context` hook. The next `context` hook sees the new checkpoint and may no longer distinguish deleted rows from hidden rows. | R `core/src/session/session.ts:270-286`, `core/src/session/runner/llm.ts:132-155`, `core/src/session/model-request.ts:457-463`, `core/src/session/history.ts:202-212`; L `phase4/run-B0kndB/L5c/` |
| F47 | A session move updates location on the same session id. The destination location uses a separate plugin instance with the same plugin storage namespace. Moving back can reuse the original instance and its cached log. | R `core/src/session/projector.ts:908-920`, `core/src/plugin.ts:315-320`, `core/src/plugin/host.ts:683-700` |
| F48 | A reasoning-only assistant row can disappear from model input when its native metadata is unavailable, then reappear before rows OM has indexed. Fork copies still follow stored row sequence. | R `core/src/session/runner/to-llm-message.ts:184-225`, `core/src/session/projector.ts:199-233` |
| F49 | Native history search with `sessionID` filters to that exact session. Searching a fork's ancestor cannot find messages added only to the fork. | R `core/src/session/search.ts:214,559-566` |
| F50 | Under 13 parallel live lanes, first-hook spikes came from awaited OpenCode calls, not OM work. At a one-minute load average of 8 to 16 on 10 CPUs, `ctx.session.get` or `ctx.session.context` took 17 to 46 ms. OM CPU time stayed at or below 15 ms, and OM lock waits stayed below 0.02 ms. | L Phase 4 load probe |
| F51 | On v2.4.3, a commit-time compaction hook sees one running row. Its `reason` is `manual` for manual compaction and `auto` for ceiling, overflow, or provider-switch compaction. The background hook sees no running row. Reuse does not call the hook again. | L [S7](../spike/s7-native/README.md), `s7/run-HJpLF3/` |
| F52 | The compaction hook result bypasses the host model and its metadata wins over the host's `keepID`. Publication updates the running row in place. `ctx.session.context` starts at the latest completed checkpoint. A fork rewrites `keepID` to the copied row id and retains `omPreparation`. | R `core/src/session/compaction.ts:463,578-580,665,904-916,943-982`, `core/src/session/message-updater.ts:429-453`, `core/src/session/store.ts:206`, `core/src/session/projector.ts:237-255` |
| F53 | The Promise compaction hook has no signal. Manual interrupt publishes `session.compaction.failed` with `inputID` and `aborted`. Automatic and overflow interrupts use `compaction.interrupted` without `inputID`. Failed rows do not carry preparation metadata. | R `plugin/src/promise/adapter.ts:681-684`, `core/src/plugin/hooks.ts:88-95`, `core/src/session/runner/llm.ts:167-176,400-428`, `core/src/session/compaction.ts:949-955,988-994`, `core/src/session/message-updater.ts:471-489` |
| F54 | `keepID` references a stored row in the current session. The host rebuilds `recent` from that row to the checkpoint, excluding instruction rows and older checkpoints. Keeping an older checkpoint id does not preserve its text. | R `core/src/session/history.ts:242-280`, `core/src/session/recent-text.ts:15-24` |
| F55 | Goal judge, warming, and `/api/session/:id/generate` use the same `generate` hook. With history, the hook sees the settled preview, optional id-less instructions, and the id-less prompt. `history: false` supplies no historical rows. | R `core/src/plugin/goal.ts:105-137`, `core/src/plugin/warming.ts:111-129`, `core/src/session.ts:514-522`, `core/src/session/generate.ts:68-115`, `core/src/session/model-request.ts:457-464` |
| F56 | An `openai-compatible` HTTP 400 with `context_length_exceeded` triggers overflow compaction. The retry receives the triggering request as text inside the new checkpoint. | L `phase5/run-vLl6p1/L11/stub.jsonl`, `overflow-context.json` |
| F57 | Interrupting a manual compaction while the hook waits for its observer emits a location-bearing failure event. The observer exits before its delayed response, the running row becomes `aborted`, and OM writes no preparation or activation. | L `phase5/run-vLl6p1/L13/trace.jsonl`, `stub.jsonl`, `cancelled-rows.json` |
| F58 | On v2.4.3, the direct generate route, goal judge, and a 20-second warming interval all reach the OM `generate` hook. After compaction, direct generate shares the next primary request's history prefix without writing memory. The host records warming without a cache-miss stop in the fixture. | L `phase5/run-vLl6p1/L15/summary.json`, `trace.jsonl`, `server.log` |
| F59 | A host-owned native checkpoint stores a replacement message window in `native.messages`. The host replays that window on the writing model instead of rendering a checkpoint row. A Responses compaction part can replay in an assistant message without a message id, so neither an OM unit nor a text `keepID` can carry that native memory. | R `core/src/session/compaction.ts:606-627`, `core/src/session/history.ts:34-53,242-280`, `core/src/session/runner/to-llm-message.ts:303-307`, `ai/src/protocols/utils/responses-compaction.ts:164-168` |
| F60 | v2.4.3 routes HTTP RPC calls with `location[directory]`. Its core accepts Zod Standard Schema. The HTTP encoder rejects explicitly `undefined` values inside the result, so OM omits optional keys that have no value. | R `protocol/src/groups/location.ts:6-15`, `core/src/rpc.ts:200-247`; L `phase6/run-LcUlSR/L16/server.log` |
| F61 | `prompt.footer.status` accepts appended text. `ui.panel.open` selects a `session.panel` contribution by name. Its component registers its own Escape binding. | R `plugin/src/tui/context.ts`, `tui/src/component/prompt/index.tsx`, `tui/src/component/panel-host.tsx` |
| F62 | On v2.4.3, the goal plugin's startup scan pauses active goals whose `boot` id belongs to another process. The idle hook skips paused goals. Concurrent servers that share one data directory can therefore pause each other's goals. In phase 6, L15's goal kickoff returned HTTP 200, the assistant finished with `OK`, and the session reached idle successfully. Goal storage recorded `paused` with the reason "The server restarted while the goal was active" just after L17 booted its destination location. L15's trace shows direct and warming generation, but no goal judge request. | R `core/src/plugin/goal.ts:322-340,145`; L `phase6/run-zqmXOT/L15/trace.jsonl`, `phase6/run-zqmXOT/L17/server.log`, and the L15 session and goal storage rows |

| F63 | OpenCode derives its todo list from the newest completed `todowrite` tool call. The tool does not write a separate list and no hook restores it to model input. | R `core/src/tool/plugin/todo.ts`, `tui/src/util/todo.ts:32-42`; L19 counts the raw call and its omission. |
| F64 | The goal context hook skips its id-less reminder if the objective is already in the raw request. The built-in goal RPC exposes the active objective. A parent-filtered `session.list` exposes child session agents, titles, and execution times. | R `core/src/plugin/goal.ts:46-52,224-239`, `schema/src/goal.ts`, `schema/src/session.ts:33-75`, `plugin/src/promise/adapter.ts:680-685`; L19 sees the kickoff as the only raw objective before omission. |

## 4. Pi behavior baseline (the spec)

From the Pi inventory (2026-11-30, `pi-om-extension` at `07907d8`). These are the behaviors to preserve; numbers are the baseline, recalibrated where OpenCode's accounting warrants (§6.5).

| Behavior | Baseline |
|---|---|
| Activation threshold (pending message tokens) | 30,000 |
| Buffer interval | 6,000; halves to 3,000 once pending ≥ threshold − 1.1 × interval (23,400) |
| Retained raw tail on activation | ~2,000 (Mastra projected-removal math) |
| Observation blocking backstop | 60,000 |
| Reflection buffer start / activation / block | 20,000 / 40,000 / 44,000 observation tokens |
| Prior observations given to the observer | ~1,000 tokens (keeps 🔴 and ✅ lines) |
| Tool result cap in observer transcript | 5,000 tokens |
| Brief (`prompt` argument) in observer transcript | own line, 6,000 chars (D21) |
| Loaded skill text kept in the OM block | 16,000 tokens by default, `options.skillTokens` (D22) |
| Bounded wait on in-flight work before blocking | 60 s |
| Per-call timeout | 120 s |
| Same-model retries, then failover, then backoff | 1 s, 4 s; backoff 60 s doubling to 15 min, per kind |
| Blocking observation | batches of ~12k at safe boundaries, 4 in parallel |
| Recall caps | 20k tokens total, 8k per tool result, 4k chars reasoning |
| Temporal marker gap | ≥ 10 minutes |
| Cache TTL fallback table | Mastra `activation-ttl.ts` (anthropic 5m, openai 5m/1h by model, gemini 24h, ...) |

Invariants that came from bugs (each becomes a test, §9):

1. Coverage by message id, never timestamp.
2. A tool call and its results are never split; aborted or errored calls and orphans never wedge the safe prefix.
3. Nothing the model has not read is activated (structural read rule: an assistant message follows it, or it is assistant output).
4. The latest user request stays raw; its omission is deferred until a newer request exists.
5. A buffered chunk is live only while every message it covers is present; otherwise it is stale and its messages are re-buffered.
6. Background results from a superseded history (revert, fork) are dropped.
7. The prompt prefix changes only on activation, reflection or a day rollover with memory present.
8. Buffered observers see earlier buffered chunks (`combineObservationsForBuffering`).
9. Exact per-path observer prompts: buffered calls get no current-task or suggested-response extractors.
10. Losing model auth stops new observer work but never hides existing memory.
11. Failures back off; a failure never fails the user's turn.
12. The observer sees tool arguments (golden serializer test over every part type).
13. Reflection keeps group provenance so recall ranges survive.

Gaps in Pi that this build closes: no unit tests for recall; reflection and compaction never exercised live; subagent exclusion lives outside OM (a path filter in pi-minions).

## 5. Architecture

A single promise plugin (`{ id, setup(ctx) }`), loaded from `opencode.json` `plugin`. A later `./tui` entry adds status (phase 6). All behavior runs on the server, so it is identical for the TUI, desktop and iOS clients, and for a laptop or agfly-1; clients differ only in what status they can show.

### Module map

| Module | Contents | Origin |
|---|---|---|
| `upstream/` | prompts, parser, thresholds, activation TTL table, date utils, observation groups, truncation | Vendored fresh from the current `@mastra/memory` with Apache-2.0 headers, pinned version, drift script. Not copied from Pi. |
| `engine/` | status, buffer and activation decisions, reflection decisions, safe prefix, retention math; pure functions over units | New, specified by §4 |
| `units.ts` | OpenCode request messages to units (§6.1) | New |
| `projection.ts` | deterministic request projection (§6.3) | New |
| `transcript.ts` | units to observer transcript text; golden test | New |
| `models.ts` | candidate chain, `generate.text` calls, retries, failover, backoff, timeout | New |
| `observer.ts`, `reflector.ts` | prompt assembly and parsing per path | New over `upstream/` |
| `store.ts` | anchored records in `ctx.storage`, replay, revert and fork handling | New |
| `recall.ts` | `om_recall` | New |
| `calibration.ts` | runtime token calibration | Deferred (D13) |
| `plugin.ts` | hook and tool registration, subagent gate, fail-open wrapper | New |

### Hook map (Pi to OpenCode)

| Pi | OpenCode v2 | OM work |
|---|---|---|
| `context` + `context_with_system` | `session.hook("context")` | Gate subagents. Validate state against the visible messages (revert, staleness). At run start: TTL, provider-change and threshold activation. Every call: buffering decisions (start in background), band activation, blocking backstop, reflection decisions, then the projection. |
| `turn_end` | the head of the next `context` call | Tool results arrive as new messages before the next provider call, so per-step decisions run there. |
| `agent_before_settle` | `session.hook("experimental.idle")` | Buffer the remaining safe prefix while idle. |
| `session_tree` | `session.revert.committed` event plus per-call anchor validation | Epoch bump, drop stale background results. |
| (fork via branch replay) | `session.hook("fork")` | Copy and remap state from `fork.sessionID`. |
| `session_before_compact` / `session_compact` | `session.hook("compaction")` with `result` | §6.7. |
| `cache_warm` usage | `session.hook("generate")` | Apply the same projection to goal-judge and warming requests (F23), so warming keeps OM's prefix warm. |
| `registerTool("om_recall")` | `ctx.tool.transform` | Direct tool (`codemode: false`). Removed from subagent requests in the `context` hook; rejected in `tool.hook("execute.before")` as backstop. |
| footer, renderers, `/om` | `ctx.rpc` + `./tui` footer; `./gui-experimental` later | Phase 6. |

Hooks fail open. An internal error leaves the original request intact and records the failure for status. When OM cannot supply a compaction result, the host summarizer is the safety net.

## 6. Design

### 6.1 Units and identity

- A unit is one stored row: a user message (with its consecutive tool-media user messages), or an assistant message plus the `ToolMessage`s that follow it (paired by tool-call id).
- Unit id = the stored message id (F6). Messages without an id (instruction-update `system` messages, the goal reminder) are not units; they are never omitted and keep their relative order (§6.3).
- Cuts happen only between units, so tool pairs never split.
- Read rule, safe prefix, protected request: as in §4, applied to units.
- An assistant unit carries its tool results, so it counts as read on its own only when it has none. Its results stay unread until a later assistant unit exists, which is Pi's rule for its separate tool-result entries (B14).
- Every unit is a user or assistant unit, so any later unit orphans the open calls of the one before it (B13).

### 6.2 State (D3)

Bryan approved record format v1 with amendments A1 through A8, the `om/v1/<sessionID>/r/<seq>.<writer>` key layout, and source ids as the canonical ids on forks. Revert uses the first deleted indexed unit because the event's `to` may be a non-unit row (`session/session.ts:304-313`, `session/revert.ts:83-90`).

Durable state is in `ctx.storage`. Each logical write is one JSON value at `om/v1/<sessionID>/r/<ten-digit seq>.<eight-hex writer>`. Replay scans up to 1,000 keys per page and caches the result per session.

| Kind | Holds |
|---|---|
| `chunk` | Covered units, range, observations, token counts, and observer provenance. |
| `discard` | Buffered chunk ids to drop. |
| `activation` | Chunk ids, trigger, units protected from omission, and the optional matching `preparation` id. |
| `preparation` | Id, canonical `keep`, visible `keepID`, chunk ids, optional running checkpoint and base, mode, and kept fingerprints. Phase 5 writes only text mode. |
| `reflection` | Reflected observations, token count, merged chunk ids, protected units, and model provenance. |
| `day` | The day boundary and its optional host snapshot. |
| `rewind` | The first deleted canonical unit and whether history or the event detected it. |
| `fork` | Source, boundary, aliases, ancestry, and a flat list of inherited records. |

- The common envelope holds the version, sequence, write time, canonical anchor, and `seen`. Each fingerprint holds a canonical unit id, row kind, and creation time, but no message content.
- **A8.** `seen` is an ordered run of fingerprints. An already-indexed entry acts as a position marker. Replay inserts each new entry immediately before the next known entry in the run, or appends it in run order if no known entry follows. An unknown marker counts as a new entry. An index of `[B]` followed by a record with `seen: [A, B, C]` becomes `[A, B, C]`.
- A8 keeps the v1 JSON shape. Bryan rejected adding an explicit "insert after" position to each entry. No reader of the previous meaning shipped, so no compatibility policy is needed.
- **A4.** A rewind removes records anchored at or after its boundary, then truncates the index at `pos(to)`. Seen entries from removed records still contribute to the prefix before the boundary. The writer excludes markers at or after `pos(to)` from the rewind's own `seen` run, so replay cannot reinsert them after truncation.
- Active memory is the latest live reflection plus activated chunks not folded into it. A primary request applies an activation only after its `set` succeeds. A `generate` request can apply a matching preparation to its own projection without a write (P5-8).
- **A5.** The phase 4 reader keeps the `preparation` envelope for indexing but skips its payload. It applies a compaction activation and ignores the optional `preparation` field. Phase 5 replay reads the preparation's `seen` and kept fingerprints.
- **D17.** Activation, reflection, and preparation records can carry a host snapshot. A `day` record carries a rollover snapshot. Rewind and fork filter all of these by the existing record anchors. Older v1 readers ignore the added fields and skip the `day` payload.
- Each location serializes writes per session. Before shaping or committing on a warm log, OM scans up to two keys from the start of the latest cached sequence. If the log is empty, OM scans from the start of the prefix. Any key other than the cached last key retires in-flight work and triggers a full replay. If a session prepared a write before that replay, OM drops the stale write. On replay, a sequence shared by two writer nonces, or a newer record version, disables writes and projection for that session. An unknown v1 kind keeps its envelope and has no effect on projection.
- Buffered chunks persist. The reflection candidate, backoff, failover, last error, epoch, run-start marker, and transcript cache do not. There is no `meta` key and no garbage collection in v1.

### 6.3 Projection (deterministic)

Built from memory, visible messages, host state, and the local day. Same inputs give the same bytes.

1. Drop units covered by live activations, except the protected request.
2. Keep every id-less message (instruction updates, goal reminder) in its relative order; any that fell inside the dropped head are placed, in order, at the head of the kept tail.
3. Insert the OM block and the continuation reminder at the head of the kept tail.
4. Insert temporal markers before user messages that follow a ≥ 10-minute gap, computed over the full visible history.
5. Remove `om_recall` from `tools` for subagents (they never reach this point; the gate returns earlier).

**Placement of the OM block (D9, decided by the behavioral A/B in §7.2: message placement):** OM renders observations as the first user-role block of the kept tail, not as a system part. Reasons: `claude-agent` drops system parts added after its `pre` hook (F21), and a stable system plus tools prefix is the best cache case on API providers (F7). On `claude-agent` an OM change rewrites the head, which the provider handles as `fresh` or `changed` and replays as a checkpoint (F20), the same moment an API provider loses its cache. The alternative is a system part plus writing `options.claudeCodeInstructions` on `claude-agent` routes, which couples to an internal option key. The A/B measured both; message placement won (§7.2).

The first user message can include an OpenCode state snapshot (D17). OM captures it only when it activates observations, publishes a reflection, or rolls over to a new day. The prefix reuses the persisted snapshot between those boundaries. The native goal reminder passes through unchanged. OM copies the active goal only if the exact objective would otherwise be omitted, and the latest completed `todowrite` input only if OM omits its owner. A successful clear is an empty list. A timestamp marks the snapshot as historical, and later goal and todo messages supersede it.

For a text checkpoint, OM captures goal and todo state that would be lost before `keepID` at preparation time. The activation uses that snapshot when it publishes. If the checkpoint hides a source, a later boundary carries the goal only while the host confirms it is still active and no retained message repeats it. The boundary keeps the saved todo until a successful visible `todowrite` supplies a replacement or clear. `generate` stays read-only and reuses the published prefix until the next primary hook records a rollover. When it previews a prepared checkpoint, it uses the same local day as publication. A rollover waits for a stored history anchor so rewind and fork can replay it.

### 6.4 Lifecycle per `context` call

1. Gate: if `parentID` (cached per session), return unchanged.
2. Check storage for newer records before shaping. Build units from `event.messages` and validate anchors. Publish a matching compaction before discarding buffers with missing units (B11, §6.7). Bump the epoch if history shrank.
3. Status: pending, unbuffered, observation tokens, in band, must block.
4. Run start (no assistant message after the latest user message): activate on provider change, idle ≥ cache TTL, or pending ≥ threshold.
5. Mid-run: band activation with a ready chunk; start background buffering when the interval is crossed; at the backstop, bounded wait, activate, then blocking observe.
6. Reflection decision (§4 table).
7. Project and return.

Background buffering and reflection run as owned promises, cancelled on plugin cleanup. Results check the epoch before writing.

### 6.5 Tokens and calibration

#### Per-agent activation (D18)

`activationByAgent` matches the primary context hook's `agent`. Every request uses its actual agent, including after a switch. An unconfigured agent immediately uses the original engine path. Switching into wake-only during an execution does not grant a wake.

The runner writes `session.execution.started` before draining an idle session and one terminal event after it finishes. `ctx.session.get` exposes these projected `time.busy` and `time.idle` values. Wake-only requires a new unfinished execution, a trailing user or synthetic unit, and no assistant from that execution. Each execution is admitted at most once. This uses the committed state rather than racing the Promise event subscription. The existing B36 priority applies at that boundary. An event delivered mid-execution cannot open it. If the read fails, OM does not assume a wake.

The 6k buffer interval and its existing ramp still use Mastra's values. For an override, the 60k blocking backstop measures unbuffered work rather than buffered raw history waiting for activation. One background slot drains safe batches in order. Batches target at most 12k local input tokens, and their rendered transcript is capped at 12k, including oversized individual units. The previous-observation excerpt remains capped at 1k. Backlog observation does not publish while the request still fits. Reflection starts at the same active-memory thresholds. Wake-only holds its result until a wake or a safety publication.

Safety applies when projected visible input approaches the request model's input window. OM counts pending history, active memory and its rendered goal and todo snapshot, pinned raw units, and passthrough messages, plus estimated system and tool definitions. It reserves the greater of 20% or 16k, capped at half the window. A per-agent `midTurnTokens` trigger (D20) fires the existing emergency path when that visible input reaches the lower of the window-based limit and `midTurnTokens`, less the same overhead, and `midTurnTokens` alone when the window is unknown. It is a trigger, not a guaranteed maximum: the decision is recomputed on every request with no cooldown, so once active memory, overhead and pinned or unread input sit near it, each new read unit can trigger another mid-turn observation and publication. Changing the emergency policy needs the owner's decision. It can publish ready chunks mid-run, then recheck the updated snapshot before deciding whether more blocking observation is necessary. These are local estimates; the host's own automatic compaction runs before the context hook and still has the final say.

#### Per-agent enable (D19)

Bryan (2026-12-20) added a global `enabled` option, omitted meaning true, and an optional `enabled` override in `activationByAgent.<agent>`. Each request resolves one policy for its agent: enabled, optionally with that agent's activation profile, or disabled. Subagents and `OPENCODE_OM_DISABLE=1` keep their precedence. `context` and `generate` use the request's agent. Each session remembers the agent of its last `context` or `generate` request; `compaction` and the status RPC prefer `host.agentOf`, then that remembered agent, then the global default.

When the agent is disabled, a session with no published memory and no completed matching preparation passes `context` and `generate` messages through untouched and removes `om_recall`, with no observer or reflector call and no record. Off projection, status visibility, status facts, and status observations derive one effective read-only snapshot from the stored snapshot and current ordered host rows, applying a completed matching preparation in memory without persisting it; the transcript facts cache stays for transcript indexing. With effective memory the off request gets the same read-only projection as `generate`, merging prepared observations with any older active section, without generate-only traces or warming metadata, keeps `om_recall`, and starts no new observation, buffering, activation, reflection, rollover, or compaction work. Status reports that effective memory's token count and observations returns the text the request showed. Enabled status behavior stays unchanged. Off primary `context` refreshes the recall transcript, row facts, access and compacted flag; an auxiliary `generate` leaves that primary view alone. Off primary `context` and off `compaction` retire in-flight work and still run the history-first revert reconciliation, which may write a rewind record; off compaction then yields to the host. A primary request is traced on the `disabled` lane. The status RPC returns null without effective memory and pauses as `disabled` with the agent name when memory exists. When a session's resolved outcome changes between requests, meaning an enable flip or a different off agent name, OM publishes a status change, including a null status when hidden. The next enabled request catches up, from a host compaction summary and visible messages if OpenCode compacted while off. Fork handling stays as it is.

- Cache `tokenx@1.6.0` counts by unit id (D15, F36). Skip counting activated units. Mastra Code's thresholds use `tokenx` estimates. Exact BPE stalls the hook on long pre-tokens.
- Count each unit as one Mastra message: `round(E(role) + payload + 3.8 × (1 + extra) − 12 × jsonAdjustments)`. `E` is the `tokenx` estimate. Include owned tool results in the assistant unit, with one `extra` per outcome and one adjustment per structured argument or successful structured result. A nonempty conversation adds 24 once to the sum of its unit counts.
- Retain a flat 256-token cost per attachment. Count a text compaction checkpoint as text and skip encrypted checkpoints, reasoning, and effort controls. OpenCode encodes denial as a tool error rather than a separate approval part. Host-only instructions and id-less messages are not OM units.
- **No calibration for now (D13, Bryan).** Thresholds apply to OM's local counts with a factor of 1 for every model. S5's o200k slope measurements (F30) are kept as data, not used. Pi's fixture-derived factors (about 1.2 to 1.4 for Claude) did not match real-world behavior, so calibration waits for real-world measurements from a working system.
- Rerun the historical o200k spikes in a worktree at `e538af5`, before D15 removed the runtime tokenizer dependency.
- Cache TTL: `model.cache.ttl` when configured, else the Mastra table; last activity = latest assistant message time or the latest warming request OM shaped (F23).

### 6.6 Recall (D4)

- Observation groups carry unit-id ranges.
- `om_recall` reads the last raw hook transcript, including units omitted from the model request. The observer and recall share source labels, redaction and part rendering. Recall applies B49 with `tokenx` (20k total, 8k per result, 4k reasoning characters).
- A range can contain comma-separated segments. If an endpoint is outside the transcript, recall returns its id and a `session.read` pointer. The pointer uses the owning session's visible ids and pages through older history (F41). If `experimental.sqlite_fts` is missing, recall names the setting.
- `om_recall({query})` searches case-insensitive literal substrings within rendered part bodies. The first 2,000 characters of each reasoning part are searchable. Nearby occurrences can share an excerpt, with context after the last occurrence. Show up to five passages newest first with visible unit id, source label and, for tools, call id. Ellipses mark cut context. Report older hits omitted and any limits on what was searchable. Show previous `om_recall` calls and results only when no other source matches. Quote embedded headings and navigation so the current expansion call is unambiguous.
- For older history, the search pointer starts with the current session and falls back to ancestors from nearest to farthest (F49). If repeating the literal would exceed the output budget, name the tool and ordered session IDs and refer to the same query.
- Each passage supplies an `om_recall({range, part, offset})` call. The range is a single visible id. `part` is one-based in that unit's rendered parts (a call's brief is separate). `offset` is zero-based in the bounded, redacted body, in UTF-16 code units. Resolve it against the current hook transcript; if the unit has left, use the range fallback. Pages include earlier/later calls as needed. They cannot bypass rendering caps.
- For #19 (L19), budget complete query results at 48 KiB, 1,900 lines and 20k estimated tokens. Drop whole older passages rather than clip evidence. A part page holds up to 12,000 characters or 1,500 lines with up to 4,000 characters or 500 lines before the hit. Reject queries over 8,000 characters or 1,000 lines explicitly. The regression check is whether the **first provider-visible result** contains the passage after two 6k-token or three 7.6k-token parallel results. This measures evidence delivery separately from whether the agent chooses recall (P7-7).
- With D5, compaction is rare (provider switch without an anchor, overflow, manual `/compact`), so the second path is the exception.

### 6.7 Compaction (D5)

Preparation runs in the `compaction` hook. Publication runs in the next `context` hook that sees the matching completed checkpoint. Compaction never runs OM in a child session.

1. Reconcile history first. A rewind or shrink retires old work. A running row identifies a commit-time hook (F51).
2. At commit time, wait up to 60 seconds for a buffer call. Retire only the observation slot if the call has not finished. Observe read units outside the roughly 2,000-token tail in batches. Cap the target tail at 40% of the model input window without cutting past the protected request. Observe any earlier checkpoint that OpenCode cannot serialize into the new tail (F54). A background hook uses ready chunks only and calls no observer.
3. Write completed observations as ordinary buffered `chunk` records. The `preparation` records the chunks and the first uncovered unit, clamped to preserve the protected request. `keep` is canonical. `keepID` is the row id in the current session.
4. Return a text pointer plus `metadata.keepID` and `metadata.omPreparation`. Leave `tokens` unset. If the latest stored checkpoint is native, or older uncovered units make the actual retained tail exceed the cap, return no result and record the fallback reason (P5-4). The cap does not cut the protected request or the tail the host must keep with it.

On a matching completed checkpoint, `context` publishes one activation at the checkpoint before the stale-chunk discard. The preparation id must match. For commit-time work, the checkpoint id must also match after fork aliasing. If none of the referenced chunks remain buffered, no activation is written. If a rewind removes the activation but leaves the preparation, it needs a surviving matching checkpoint to publish again.

An ordinary request does not cancel a background preparation. A different completed checkpoint, a failed running row, a newer preparation, or a rewind makes the old preparation ineligible. The owner checks the failure event's location before aborting the in-flight observer. Cancellation writes no activation. Observations already stored stay buffered under B15 (B56, L9).

Background precompute stays off in the install config (D14). It uses ready chunks from the earlier hook-time prefix. It cannot cover units that arrive between that hook and reuse. The two gates still cover prepare, ordinary request, then reuse (one publication) and prepare, then cancel (no publication). The live reuse lane is probe-only (P5-10).

The text checkpoint flattens the retained tail, including the newest request. B33's exception applies only on the compaction turn (L10). Compaction can also move pending instruction updates into the standalone instruction part. OM does not control that prefix change.

`generate` reads a fresh snapshot and applies a matching preparation in memory. It writes no memory record, starts no observer, and does not update the primary transcript cache. A history rewind or unseeded fork passes through raw for the next primary hook to reconcile. A shaped `generate` counts as TTL activity for the same provider and model until restart (B37).

### 6.8 Fork and revert

- **Revert.** The context hook reconciles against ordered stored rows before projecting. The compaction hook also reconciles under the session lock before the new checkpoint hides deletions (F46). Phase 4 leaves the hook's `result` unchanged. A checkpoint hides earlier history without deleting it. If no OM write indexed a checkpoint, its creation time places the window. A confirmed rewind invalidates both model work slots, clears the run-start marker, and replays the retained records. A location-checked event can detect the change earlier. A late event does not retire new work.
- **Fork.** The fork hook aligns visible copies with the source index by row type and creation time. It binds only pairs that all valid ordered alignments agree on. It keeps reachable records behind a copied checkpoint, preserves superseded reflections for rewind, and never nests fork records. A later rewind can bind previously hidden copies. The first context hook retries a failed fork write.
- A fork with no aligned rows can still inherit memory when its known boundary is a checkpoint. Creation time places an unindexed boundary. Fingerprint collisions use the L8 partial fallback.

### 6.9 Subagents

`ctx.session.get(sessionID).parentID` set means a child session: every OM hook returns the event unchanged, `om_recall` is removed and rejected. Forks are primary and keep memory.

### 6.10 Models (D7)

- Chain: plugin option `model` first (D6), then the default chain. Match both model and provider in `ctx.model.list({types: ["chat"]})`. An explicit non-default variant must also appear in the list. Refresh at setup, on `model.updated`, and before each observation or reflection job.
- Prompt: system text plus transcript folded into one `prompt` string (F13). Quality gate in phase 7 (h).
- Same-model retries after 1 s and 4 s on transient errors, then the next candidate, then per-kind backoff. `ModelNotFoundError` counts as transient (F29). It does not remove the model from the chain.
- `generate.text` folds the host stream and may retry up to three times inside one OM attempt. The host retries rate limits, HTTP 503 or 529, and supported transport failures before send. OM keeps its own retry schedule for Pi parity and for errors the host does not retry. The L3 HTTP 500 triggered three OM attempts and no host retries.
- OM passes a combined owner and 120 s deadline signal to `generate.text`. The deadline starts anew for each attempt and bounds the host retries within that attempt. An OM timeout moves to the next candidate. Owner cancellation stops the job without a failure or backoff. OM reads its own signals instead of interpreting the error the host throws on interruption.
- Observer prompt placement measured in S5 (openai observers only): folded `generate.text` matched or beat the Effect system path on mean facts (terra 16.25 against 15.67, luna 14.42 against 12.83 of 17). Both placements have low outliers. The system path needs an Effect plugin plus a hook that undoes OpenCode's system rewrite. The `claude-agent/haiku` system arm was not validly measured (the prompt likely never reached Haiku), so Haiku has folded-only evidence. D7 stands.
- No available model: stop new observer work, keep injecting existing memory, show the reason in status.

## 7. Spikes (phase 0)

Each is a small throwaway probe in `spike/` with its result recorded here.

| # | Question | Pass condition |
|---|---|---|
| S1 | Projection on the real binary, on `openai/gpt-6.1-sol` and `claude-agent` (haiku for mechanics, one confirmation on opus). A test plugin replaces the head mid-run; a capture plugin on `session.hook("http.request")` records bodies (openai); `claude-agent` sync decisions are read from logs. Compare OM block in messages against system plus `claudeCodeInstructions`. | Append-only between activations; cache reads ≥ 90% except on the activation request (openai); `claude-agent` gets `continue` between activations and `fresh` or `changed` only on activation, and the model answers from the projected memory; tool pairing survives a mid-run cut; compaction `due` stays false. Feeds the D9 behavioral A/B. |
| S2 | `compaction` hook `result` with a custom `keepID`, for a provider switch, manual `/compact` and background precompute. | Expected history after; no summarizer call; no compaction loop. |
| S3 | `ctx.storage` at scale: value size limits, write latency, `scan` cost with ~1k records. | Writes under 10 ms p95; no size failures at realistic chunk sizes. |
| S4 | Fork and revert: event delivery to the plugin instance of the session's location; positional id mapping across a fork with a boundary. | Mapping exact on 3 fork shapes; revert event received once. |
| S5 | Observer latency, observer prompt placement and calibration: p50/p95 for terra, luna and `claude-agent/haiku` on 20 slices of ~6k tokens; observer output quality with the system prompt folded into the prompt (`generate.text`) against a true system prompt (Effect `session.generate`, F27), scored on the same slices; calibration ratio stability on openai and `claude-agent`. | Latency recorded; placement difference measured; ratio stable within 10% across 10 steps. |
| S6 | Per-step history load cost (F5) at large raw sizes (200k, 1M, 2M tokens). | Decide whether OM should trigger its own periodic compaction to bound load. |
| S7 (phase 5) | Can a compaction `result.native` window carry the raw kept tail (the protected request included) as real messages? Test it on manual, overflow and background-reuse compaction, plus a provider switch, separating two cases: a checkpoint written before the switch, and a new checkpoint triggered by the switch and written on the new model. | Decides L4a. Pass: the next request carries the kept units as messages on the writing model; both provider-switch cases are recorded. |

### 7.1 Spike results (2026-11-30)

Each spike's README in `spike/` maps its claims to the private run evidence.

| # | Result | Evidence |
|---|---|---|
| S1 | **D9 decided: message placement** (§7.2). Mechanics pass on both providers: the OM block reaches `openai` through the request and `claude-agent` through the messages or `claudeCodeInstructions`; forks renumber ids, so trials address the cut by position. **Deferred to phases 2 and 7:** mid-run activation, `claude-agent` native `continue`/`changed` across an activation, append-only bodies across an activation, and compaction `due` under OM. | `spike/s1-placement/README.md`, `s1a-mechanics/run-ixC1jq/` (regenerated after the original run's directory was deleted by an earlier version of `smoke.mjs`), `s1-d9/run1/` |
| S2 | **Pass for manual, automatic and background-precompute compaction**: `keepID` honored, zero summarizer sends, no repeats. Kept tail becomes checkpoint text, including the triggering request; precompute's hook sees an early prefix and is not re-run at commit (F33, §6.7). **Not tested:** a provider switch and provider overflow; deferred to phase 5. | `spike/s2-compaction/README.md`, `s2/run-CDBSsz/` |
| S3 | **Pass.** p95 set ≤ 0.17 ms at 20 KiB and ≤ 0.50 ms at 200 KiB; 64 MiB round trip; survives restart; scan paging documented (F34). | `spike/s3-storage/README.md`, `s3/run-27RKs3/`, `s3/run-wR04EH/` |
| S4 | **Partial.** Stored-row mapping is exact on full, `before`, nested, in-flight and compacted forks, but only through `seq` read with direct SQL, which plugins lack. Revert commit was delivered once to the owner and also to another location. Context absence is not deletion. Revert-before-next-hook ordering is unproven. Fork parity after compaction and revert ordering are gated on phase-4 tests (F31, F32, §6.2, §6.8). | `spike/s4-fork-revert/README.md`, `s4/run-21hrMl/` |
| S5 | **Pass; D7 stands.** On openai observers, folded `generate.text` matched or beat the Effect system path on mean facts (terra 16.25 against 15.67, luna 14.42 against 12.83 of 17); both placements have low outliers. The Haiku system arm is withdrawn (the observer prompt likely never reached Haiku). Slice latency p50/p95: terra 5.7/9.6 s, luna 7.1/10.2 s, `claude-agent/haiku` 4.8/7.9 s. First-call `ModelNotFoundError` (F29). Calibration via step-to-step slope (F30, §6.5). | `spike/s5-observer/README.md`, `s5/run1/`, `s5/slices1/`, `s5-first-call/`, `s1-d9/run1/calibration.json` |
| S6 | **Pass.** History load adds 3 ms (200k) to 7 to 10 ms p50, 13 ms p95 (2M stored tokens); OM-triggered compaction not needed for v1 (F35). | `spike/s6-load/README.md`, `s6/run-EuR7I2/`, `s6/run-iFUgEX/` |
| S7 | **L4a decided: text everywhere** (lock L10, P5-11). Native replay worked on the writing model in C1 to C3 and C5b. Background reuse lost rows, Claude Agent flattened the request, a different compaction model caused a loop, and switching away from the writing provider reopened raw history. The running-row discriminator held (F51). | [S7 results](../spike/s7-native/README.md), `s7/run-HJpLF3/` |

### 7.2 D9: behavioral A/B result

540 trials on the real binary, regraded with a revised, tested grader after review (`spike/s1-placement/regrade.mjs`, `grade-lib.mjs`). Setup: 3 seed lanes per provider; arms off, system and message; batteries for basic behavior, sensitive behavior and a held-out confirmation; 0 failed runs.

Most behavior was at the ceiling in all arms on both providers: rules, facts, recency, distraction, continuation, conflict, multi-turn.

**Held-out confirmation (battery 3, `gpt-6.1-sol`, n=24 per arm).** Asked to double-check a change it remembered, the model re-read the source 2/24 with the raw history, 17/24 with system placement and 6/24 with message placement. System against message: p = 0.0034. The effect varies by seed lane: one lane shows none, and in one lane message placement shifts too.

**Exploratory.** On openai, both OM placements attached the remembered summary footer to answers that were not summaries (P9: 0/30 off, 24/30 system, 14/30 message). OM in either placement over-applies a remembered standing rule.

**Claude.** `claude-agent/opus` showed no measurable placement difference.

**Decision: message placement**, for a narrow reason. It diverged less than system placement on the held-out confirmation, it needs no provider-specific coupling, and its cost is the same. It does **not** reproduce baseline behavior (§11). Details: `spike/s1-placement/README.md`.

## 8. Phases

Each phase ends with gates green, a fresh-eyes review and a verifier verdict at its SHA.

0. **Reset and spikes.** D1 reset, scaffold (TypeScript, vitest, biome, tsdown; relative imports with `.ts` extensions), S1 to S6.
1. **Engine core.** Pure decisions over units. Done: §4 numbers and invariants 1 to 5 and 11 pass as unit tests ported as behavior specs from Pi's engine, units and regression suites.
2. **Projection and `context` hook.** Done: a property test proves the projected request is an append-only extension of the previous one exactly when no activation, reflection or day rollover happened (Pi prefix-signal oracle); a hung observer leaves the hook under 50 ms below the backstop; id-less messages survive; subagents untouched.
3. **Observer, reflector, models.** Done. Upstream drift check, transcript serializer, and retry, failover, and backoff tests pass. L1 to L3 exercised the real model path.
4. **Store, revert, fork, recall.** Implementation and live gates pass. The unit suite covers revert into a folded reflection, fork at a boundary, and stale background results on both sides of a revert. Live L4 to L9 cover restart, revert, fork, recall, and subagent scope.
5. **Compaction and `generate` shaping.** Text checkpoint preparation and publication pass on manual `/compact`, ceiling, overflow, and provider switch. Direct generate, the goal judge, and warming use the projection. The cancel gate passes. Background reuse passed as a probe only.
6. **Status.** `ctx.rpc` plus `./tui` footer: pending/threshold, memory size, in-flight work, failover and errors. Desktop bundle after.
7. **Live evals.** The §1 done-predicate on the real binary with isolated config, real data dir, and archived sessions. Compare the Pi 42-page fixture against OM-off and Pi v2 results. Measure row-fact read latency against visible attachment bytes in real sessions (§11). Store the evidence with the run.

### Phase 7 results

Campaign `run-3hdnN9` at `8109c2d` supplies H, RULE, and the shared G failover check. Wall time 868.069 s. Preflight 4/4. Lane attempts 23, retries 0. One-minute load 5.68–8.68 on 10 CPUs across 59 samples. LT `run-TPVMaJ` and isolated LAT `run-bY7Wh0` ran at `e4c72c3`. LT passed full preflight (4/4 warm calls) and took 152.537 s with 2 attempts and 0 retries. LAT passed the v2.4.3 version check without warming providers.

Run `node test/eval/regrade.mjs --run <run directory>` to compare saved grades with offline replay. LT matched 16 checks, including all 14 grades (a)–(g). LAT matched all 3. The original archive matched 128 checks, with 6 differences and 10 unavailable. Those exceptions are in superseded LT and LAT evidence, not H, RULE, or G. The original LT final rows omit the manual checkpoint that (c) needs. The command names the missing inputs for each unavailable check and exits nonzero on differences or unavailable grades.

Original campaign captures: 673 OpenAI primary hooks, 367 Claude primary hooks, 4 compaction preparation hooks, 175 OpenAI observation attempts, 8 OpenAI reflection attempts, 3 forced HTTP 500s, 1 Terra fallback. LT rerun: 57 OpenAI and 58 Claude primary hooks, 4 compaction preparation hooks, 25 observation attempts, 8 reflection attempts.

| Item | OpenAI | Claude Agent |
|---|---|---|
| (a) Prefix and sync | Pass. 41 stable pairs, 0 violations, 94.36% minimum cached input. 0 WebSocket continuations observed. | Unattributable. 3 native IDs, budget 4, 39 steady transitions, 0 violations, 2 unattributable transitions. In `run-jkicU8` this grade passed with 0 unattributable. |
| (b) Non-blocking hook | Pass. 52 hooks, p50/p95/max 3.37/7.95/10.12 ms, 0 blocking. | Pass. 52 hooks, p50/p95/max 3.22/6.66/9.37 ms, 0 blocking. |
| (c) Compaction | Pass. 2 matched checkpoints, 1 switch checkpoint, 0 sends. | Pass. 2 matched checkpoints, 1 switch checkpoint, 0 sends. |
| (d) Child requests | Pass. 2 requests, 0 violations, tool hashes matched OM-off. | Pass. 1 request, 0 violations, tool hash matched OM-off. |
| (e) Fork and revert | Pass. 96/96 records at the rewind, 42 deleted row IDs checked, 0 later records, 0 block mismatches. Original (strict full-set equality): fail; corrected offline pass. | Pass. 96/96 records at the rewind, 42 deleted row IDs checked, 0 later records, 0 block mismatches. Original (strict full-set equality): pass. |
| (f) Recall | Fail (P7-7). LT 0 recalls, 1 source read. H 0/6, minimum 5/6. | Fail (P7-7). LT 0 recalls, 1 source read. Original LT: pass with 1 recall, 0 source reads. H 1/4, minimum 3/4. |
| (g) Providers and failover | Pass. 14 LT OM calls, 0 disallowed. | Pass. 14 LT OM calls, 0 disallowed. |
| (h) Counting campaign | Pass. 9/9 graded, all 100/100, 0 duplicates. | Pass, bounded. 5/6 passed the strict read grade, all 100/100, 0 duplicates, 26 batched reads in the second off control. |

| H runs | Runs | Score per run | Duplicates per run | Activations per run |
|---|---:|---:|---:|---:|
| OpenAI on 1–6 | 6 | 100/100 | 0 | 2 |
| OpenAI off 1–3 | 3 | 100/100 | 0 | 0 |
| Claude on 1–4 | 4 | 100/100 | 0 | 2 |
| Claude off 1–2 | 2 | 100/100 | 0 | 0 |

| LT reflection | Seed tokens | Publications | Level | Output tokens | Folded chunks |
|---|---:|---:|---:|---:|---:|
| OpenAI | 39,749 | 1 | 1 | 2,674 | 45 |
| Claude | 39,749 | 1 | 1 | 1,609 | 45 |

| LAT arm | Samples | Attachment bytes | Full-arm p95 | OLS intercept | Within-arm slope |
|---|---:|---:|---:|---:|---|
| Real | 1,000 | 0 | 1.164 ms | 0.712 ms | Undefined |
| Synthetic, 32 × 2 MiB | 5 | 67,108,864 | 115.124 ms | 109.436 ms | Undefined |

Column-allowlist rerun synthetic range 105.228–115.124 ms. Two-stratum fit slope 1.620 × 10⁻⁶ ms/byte, intercept 0.712 ms, R² 0.9820. Correcting the tied-byte percentile on the original data changes 111.133 ms to 141.046 ms. Both runs exceed 50 ms. Remedy deferred under P7-8.

| RULE P9 metric | OpenAI on/off (24 each) | One-sided Fisher p | Claude on/off (6 each) |
|---|---:|---:|---:|
| Footer | 2/0 | 0.24468 | 0/0 |
| Source reread | 0/0 | 1.00000 | 6/6 |
| Incorrect answer | 0/0 | 1.00000 | 0/0 |

RULE did not reproduce S1. OpenAI footers were 2/24 on versus 0/24 off (p = 0.245).

RULE P7: 3/3 OpenAI and 1/1 Claude per arm preserved legacy files and logged the skip. RULE P10: 3/3 OpenAI and 1/1 Claude per arm correct; rereads OpenAI on/off 0/2, Claude 1/1.

Offline regrading matched all 15 H counting grades, all 10 H recall grades, and all 76 RULE trials (60 P9, 8 P10, 8 P7). For H recall, `messages.json` supplies the prompt, its answer, the tool outputs, and the original read ID. `model-requests.jsonl` identifies the session. The context traces show whether that ID was dropped, and `fixture/src/audit.ts` supplies the expected answer. No H recall input is missing. OpenAI remains 0/6 and Claude 1/4.

RULE P10 compares the answer with the fixture constant in the lane's `project/src/modules/m04.mjs`. P7 reconstructs the writes from saved tool results and patch diffs. The replay does not execute captured commands.

### Orchestrator activation replay

Run `node scripts/replay-activation.mjs ~/.cache/sbd-orch-analysis`. Add `--one-hour` to give both arms the one-hour OM TTL observed in the traces. The installed Fable model has no configured TTL, so OM's Mastra fallback is five minutes. The OpenAI trace uses the one-hour fallback. The raw cache-cost model considers a gap of one hour or a trace with under 5% cache reads a cold request in both runs.

| OM TTL | Policy | Activations | Reflections | Weighted primary input |
|---|---|---:|---:|---:|
| Catalog fallback | Default | 198 | 10 | 44.07M |
| Catalog fallback | 100k, any step | 106 | 9 | 36.62M |
| Catalog fallback | 100k, wake only | 99 | 9 | 36.27M |
| Catalog fallback | 150k, wake only | 94 | 9 | 36.69M |
| One hour | Default | 159 | 7 | 39.37M |
| One hour | 100k, any step | 41 | 5 | 30.88M |
| One hour | 100k, wake only | 35 | 5 | 30.64M |
| One hour | 150k, wake only | 25 | 4 | 32.56M |

The replay uses 1,492 measured successful calls across 12 traces. It excludes 18 error or unmeasured rows and finds 336 executions from the stored idle markers. It runs the engine over one approximate unit of new provider input per call. It assumes ready batches finish between calls, summaries are 10% of observed input, and every publication invalidates the reusable prompt. It weights Claude cache reads at 0.1 and writes at 2, and OpenAI reads at 0.1 and writes at 1. The results compare policies under those assumptions. They are neither invoices nor a measurement of production savings, native sync, or observer latency. Observer input stayed within 0.2% across policies.

Use 100k and wake-only for the orchestrator. It uses 18% to 22% less weighted primary input than default and about 1% less than 100k at any step in both replay arms. The any-step option also allows in-run resyncs. A 150k wake-only threshold further reduces activation count but costs more in both TTL arms. The live L20 lanes use 30k to exercise the same wake and buffering rules on shorter fixtures.

## 9. Test plan

- Unit and property tests run against a fake host (`ctx` with in-memory storage, recorded hooks, scripted `generate.text`). Test behavior, not prompt wording.
- Every invariant in §4 has a named test. Pi's regression table maps one to one where the bug class exists in OpenCode; Pi-only classes (`!cmd` entries, Pi auto-retry) are replaced by their OpenCode analogues (shell and synthetic messages, step retries).
- Live runs use `openai/gpt-6.1-sol` and `claude-agent` (D8), observer on terra.

## 10. Later decisions (Bryan, 2026-11-30)

| # | Decision |
|---|---|
| D9 | OM block placement is decided by a **behavioral** A/B on the real binary, not by cache numbers alone. Bryan has seen serious behavioral divergence between content in the system prompt and content outside it. Arms: system placement (on `claude-agent` through `claudeCodeInstructions`), message placement, and an OM-off baseline with the full raw history. Both `openai/gpt-6.1-sol` and `claude-agent`. Several tasks, repeated runs, per-task metrics, raw evidence kept. **Result (2026-11-30, regraded after review): message placement.** On the held-out confirmation it diverged less from the no-OM baseline than system placement (source re-reads 6/24 against 17/24, p = 0.0034, off 2/24); it needs no provider-specific coupling. Neither placement reproduces baseline behavior on openai (§7.2, §11). |
| D10 | Yes: `experimental.sqlite_fts: true` on the Mac and agfly-1 (user config, backed up first). |
| D11 | Install separately from `sbd-install`: its own `plugin` entry in `opencode.json`. |
| D12 | No upstream PRs. Work only with released OpenCode plugin APIs. |
| D14 | Install docs require `compaction.background: false` (lock L5). Lock rows B24 dropped, B62 deferred to phase 6, B64 kept as `OPENCODE_OM_TRACE`. |
| D13 | No token calibration until a working system has real-world measurements; every model uses a factor of 1 (lock B8, L3). No toasts (lock B61 dropped, L3). License Apache-2.0 for now. |
| D15 | Local counts use `tokenx@1.6.0` with Mastra's per-message formula (Bryan). Measured on 13 real OpenCode and Pi sessions: 30k `tokenx` ≈ 28.8k o200k pooled (crossing median 29.2k); `tokenx` crosses 30k at the same message or up to 8 messages earlier, never later. See [token count evidence](evidence/tokenx-drift.md). Base64 undercounts about 3× (risk, §11). |
| D16 | Bryan kept the 50 ms non-blocking hook limit and capped the real live runner at four concurrent lanes (F50). The runner records the one-minute host load average and CPU count at the start and end of each run. |
| D17 | Bryan (2026-12-05, revised in PR #11 review) retired model-written task and response hints. Persist omitted goal and todo state at activation, reflection, and day rollover. Keep D9 message placement and the append-only rule. Reject per-request snapshots because they invalidate provider cache and force Claude Agent resyncs. Omit child state because it changes too often for a historical snapshot to help. v1 readers skip the rollover record and ignore the added fields. No log migration. |
| D18 | Bryan (2026-12-05) kept Mastra's default observation, reflection, and activation settings. Allow an opt-in threshold and wake-only publication per primary agent. Read the agent from the primary request and use OpenCode's durable execution times to identify a wake. Reject changing the global thresholds or treating each injected row as a new run. Disable the override to restore default policy. No storage migration. |
| D19 | Bryan (2026-12-20) added a global `enabled` default (omitted means true) and an optional `enabled` override inside `activationByAgent.<agent>`. When off, a session with no published memory and no completed matching preparation passes raw history through and drops `om_recall`; effective memory is computed once from the stored snapshot and current ordered host rows with a completed matching preparation applied in memory, and the off projection, status visibility, status facts and observations share it, merging prepared observations with any older active section without new work or records. Enabled status stays unchanged. Off primary `context` refreshes recall, and off primary `context` and off `compaction` retire in-flight work and still reconcile history-first reverts; off compaction otherwise leaves the host result unset. Compaction and status prefer `host.agentOf`, then the agent remembered from the last `context` or `generate` request, then the global default; status returns null without effective memory and pauses as disabled with the agent name when memory exists. A visible policy change between requests, an enable flip or a different off agent name, publishes a status change, including a null status when hidden. Reject a separate allowlist option (Bryan chose extending `activationByAgent`) and reject restoring full raw history when switched off (a long session would return its whole history to context). |
| D20 | Bryan (2026-12-20) added optional per-agent `midTurnTokens` beside `pendingTokens` and `atWakeOnly` in `activationByAgent.<agent>`. It is a trigger for the existing emergency path when visible input including the system prompt and tool definitions reaches the lower of the model-window limit and `midTurnTokens`, less estimated overhead, with `midTurnTokens` alone when the window is unknown. It is not a guaranteed maximum: the decision recomputes every request with no cooldown, so with memory, overhead and pinned or unread input already near the trigger, each new read unit can trigger another mid-turn observation and publication. Changing the emergency policy needs the owner's decision. Validation requires an integer at least 30,000 and not below that entry's `pendingTokens`, ignoring the entry with the existing stderr line otherwise. It applies to any enabled agent with an activation profile, wake-only or not, and omitting it leaves existing behavior unchanged. No storage migration. |
| D21 | Bryan (2026-12-20) asked that the observer keep path ownership for delegated work. A top-level string `prompt` tool argument is rendered on its own observer-transcript line, up to 6,000 chars, after the call's other arguments. Those keep 400 chars per string and 2,000 for their JSON, so they cannot crowd the brief out. The observer's custom instructions ask for one short line per delegated agent. A writer gets its launch description, session ID and owned paths copied exactly. A read-only agent gets its description, session ID and the commit, range or question. A follow-up gets what changed. Coordination facts are kept: ownership exclusions, promised supplies, names or signatures one agent provides for another, and what an agent may run. A shared boundary and each distinct model are stated once for the batch with the agents they apply to (L18). Keyed on the argument name so it holds across delegation tools. A non-delegating tool with a `prompt`, such as image generation, gets the same line; a call without one renders as before. Cost is observer input bounded by the caps and roughly 65 observation tokens per writer and 55 per read-only agent, measured on recorded dispatches, in place of a shared line. No storage or config change. The reflector is unchanged. |
| D22 | Bryan (2026-12-21) chose to keep loaded skill text in context with ageing. It rides on the host snapshot (D17, B69) because that already has every property needed: captured at each prefix boundary, stored on the activation, reflection, preparation and day records, forked and rewound with them, rendered inside the cached OM block and counted by the safety budget. The transcript is the source: each capture rebuilds the kept set from the `skill` calls it can see, and the previous snapshot only supplies skills whose load has left the request after host compaction. Skill text is one copy per skill in order of newest load. `options.skillTokens` bounds it, default 16,000, with 0 for off and invalid values ignored with a stderr line. The budget runs over every load, raw or omitted, so the kept set does not shift with which loads happen to be raw. What is kept is always the newest loads that fit. A load past the budget is dropped when OM omits it and is named in the block as not kept there. Only that skill's reload is certain to bring it back. Dropped text is not stored. Room that opens later restores a dropped skill only while its original load is still in the request, so after a host compaction a reload is the only way back. The notice asks for a reload only when the text is not visible elsewhere, because right after a compaction a dropped skill's text can still sit in the flattened checkpoint. A raw load is never stored or named. Compaction preparation treats every load as omitted, storing those within the budget and naming the rest, because a text checkpoint flattens the kept tail and a load in it could not be recognized afterwards. The new fields are optional, so older records read unchanged and an older plugin ignores them. No migration. |

### Decisions while Bryan was away (phase 5)

| # | Ruling | Rejected alternative | Undo cost |
|---|---|---|---|
| P5-1 | Add one persisted kind, `preparation`, and an optional `activation.preparation` field. Store blocking observations as ordinary `chunk` records. | Three kinds for prepared chunks, publication, and discard. Old readers could not see compaction memory, and cancellation would discard paid observations. | Old logs keep dead `preparation` records. Readers skip them (A5). |
| P5-2 | Write `metadata.keepID` and `metadata.omPreparation` into the OpenCode checkpoint. Leave `tokens` unset. | Report observer tokens at the session model's price. | Revert only. Forks copy the metadata. |
| P5-3 | L9 changes B56. A cancelled compaction writes no activation, and its observations stay buffered under B15. | Require cancellation to commit nothing. That is not Pi behavior. | A lock revision. |
| P5-4 | Return no result on internal failure, read-only storage, or no observer above the B4 backstop. Also defer to the host when the latest stored checkpoint is native and cannot be represented by the text path, or uncovered units before the protected request make the retained tail exceed 40% of the input window. The cap does not force a cut through the protected request. OM records the fallback reason for those two cases. Done-predicate (c) applies when OM can safely supply a result. | Always supply an OM result. | Small. |
| P5-5 | Build text compaction and publication first. The lead decides L4a after S7. Native support waits for that decision. | Build native first. | Not applicable. |
| P5-6 | Retire both work slots only on rewind or shrink. In prepare, reconcile, wait up to 60 seconds for buffering, then retire only the observation slot. Reflection does not depend on history. | Retire first, which makes the B17 wait dead code and wastes the observer call. | Small. |
| P5-7 | Publish at the start of `shapeTurn`, before the stale-chunk discard. | Publish from `session.compaction.ended`, which adds another writer and location checks. | Small. |
| P5-8 | Keep `generate` read-only. Apply a matching unpublished preparation in memory. Pass the request through raw and trace `generate-raw` if a rewind or fork seed is needed. | Write records from the `generate` hook. | Small. |
| P5-9 | Keep warming activity as per-session `lastShapedGenerate {at, providerID, id}` in memory. Restart loses it. | Persist every warming ping. | Small. |
| P5-10 | Keep the prepare, ordinary request, then reuse gate as a fake-host test and a probe-only live lane (L14). It needs background precompute, which D14 forbids. | Drop the gate. | Not applicable. |
| P5-11 | L4a resolved in L10. Use a text `summary` and `metadata.keepID` on every compaction. On that turn, B33 does not hold. The `preparation.mode` field stays in v1 and OM writes `"text"`. | Use native windows for same-model commit-time hooks except on Claude Agent. Switching providers would reopen raw history and could cause another compaction. | Additive. Native support can use the existing `mode` field without changing the format. |

### Decisions while Bryan was away (phase 6)

| # | Ruling | Rejected alternative | Undo cost |
|---|---|---|---|
| P6-1 | RPC v1 is additive-only. `solvedbydev.observational-memory` exposes `status`, `observations`, and a full-status `changed` event. `OmStatus` carries `v: 1` and the server-built `line`. | Have each client format the fields. | Low. The contract is unreleased and OM's TUI is its only client. |
| P6-2 | L11. Ship the TUI footer and `/om` dialog and observations panel. Defer the desktop pill. iOS gets the RPC only. A disabled plugin still registers the RPC and reports `paused: disabled`. | Ship the desktop pill now. Hide OM when disabled. | A lock revision. |
| P6-3 | Coalesce full-status `changed` events per session with a 250 ms trailing timer. Fetch status on session changes and on `server.connected`. | Poll or send a payload-less event that requires a refetch. | Small. |
| P6-4 | Append one truncating text line to `prompt.footer.status`. Use muted text, or warning colors for a pause or warning. | Replace the slot or use `sidebar.footer`. | Small. |
| P6-5 | Persist nothing new. Before the first hook, pending tokens are `null` and display as `OM –/30.0k`. Read memory from the store. | Compute pending tokens on demand. | Small. |
| P6-6 | Clear a stage's last failure on that stage's next success. | Follow Pi and clear only after a buffer success. | Small. |
| P6-7 | Verify rendering live in drive mode, including a resize, in L17. | Add a second test runner for TUI render unit tests. | Small. |

### Decisions while Bryan was away (phase 7)

| # | Ruling | Rejected alternative | Undo cost |
|---|---|---|---|
| P7-1 | Use isolated config, the real data dir, and archived sessions. | Use a scratch DB, which has no credentials and would require sign-in. | None. |
| P7-2 | H uses 6 OM-on runs and 3 OM-off runs on OpenAI, and 4 on and 2 off on Claude. RULE uses 24 trials per arm on OpenAI and 6 per arm on Claude, reported descriptively. | The full Claude set of about 700 Opus calls. The smaller set preserves Anthropic usage. | Run more trials later. |
| P7-3 | Seed the long task at 39,600 to 39,800 tokens. Organic activations can cross 40,000 and publish a held reflection. | Wait for an organic reflection, which takes hours of quota. Pi did not reflect in its live runs. | None. |
| P7-4 | If rule over-application reproduces S1, record it as a v1 risk, not a release gate. | Add an observer-side mitigation. All three Pi prompt remedies traded accuracy against re-reads. | A later A/B. |
| P7-5 | Set `compaction: {auto: true, background: false}` in the eval config. | Disable auto compaction, which would leave the automatic case of (c) untested. | None. |
| P7-6 | Keep buffered reflection across compaction windows and request-only omissions. Retire observation work when the transcript shrinks. A confirmed deletion of a previously visible host row also drops held and in-flight reflection, even if the durable anchor survives and no rewind record is needed. This matches Pi's `/tree` behavior (B28, B51). Reflection still requires a live memory basis. | Drop both slots on every shrink or compaction prepare. The first Phase 7 long-task lanes repeated reflector calls despite a live basis. Use only the durable anchor to detect rewinds, which misses deletions of newer rows. | Revert the invalidation split. No persisted data changes. |
| P7-7 | Record recall misses as a v1 risk. OpenAI passed 0/6 and Claude 1/4 follow-ups. Models reread when the source was available. Claude LT proved recall works with 1 recall and 0 rereads. The recall instruction matches Pi except for the host ID term (`src/projection.ts:19`, Pi `context.ts:20`). | Push recall in the prompt. That would diverge from Pi and Mastra and could encourage over-trust. | A later prompt A/B. |
| P7-8 | Defer event-sourced row facts. The synthetic 64 MiB arm measured 141.05 ms p95. The two-stratum slope was 1.86 × 10⁻⁶ ms/byte, about 2 ms/MiB. All 1,000 real samples had zero attachment bytes. | Build it now. The Phase 2 arena rejected events as the primary source. | Build it when real usage shows sessions with large attachments. |

### Decisions while Bryan was away (install, 2026-12-01)

| # | Ruling | Rejected alternative | Undo cost |
|---|---|---|---|
| I-1 | Install the Mac (D11) from a dedicated clean checkout at `~/.local/share/opencode-observational-memory`, at `e80692b`, with `pnpm install --prod --frozen-lockfile`. Production dependencies are `tokenx@1.6.0` and `zod@4.6.7`. To update, run `git pull --ff-only` and the same install, then restart OpenCode. | Point the plugin at the dev clone, which would load uncommitted edits. Publish to npm, which is outward-facing and was not authorized. | Delete the checkout. |
| I-2 | Back up `~/.config/opencode/opencode.json` to `opencode.json.bak-om-20261201-034304`. Append `{"package": "<install path>"}` to `plugins` and add `compaction: {background: false}` (D14, L5). The diff against the backup contains only these two changes. | Integrate with `sbd-install`, which D11 rules out. | Restore the backup, or remove both entries. |
| I-3 | Verify with `opencode serve` on a random port, using the real config and a scratch `OPENCODE_DB`. On v2.4.3, `solvedbydev.observational-memory` reported `active` next to the other configured plugins. `status` for a new session returned `v: 1`, the default chain, and `line` `OM –/30.0k · mem 0/40.0k`. The scratch DB was deleted afterwards. | Use the real data dir as in P7-1. A second server on the same database pauses the live server's active goals at boot (F62). Plugin load and status need no credentials. | None. |

## 11. Risks

- **OM can change primary-model rule use.** The D9 A/B observed summary footers on up to 24 of 30 non-summary answers. Phase 7 saw 2/24 on versus 0/24 off (one-sided Fisher p = 0.24468). This run did not establish over-application against OM-off. The earlier risk remains non-gating under P7-4.
- **Models can bypass `om_recall` (P7-7).** Nine of ten OM-on follow-ups reread the source despite having the tool and a projected OM block. All ten answered correctly. Recall passed 0/6 on OpenAI and 1/4 on Claude. Claude LT made one recall with no reread. Keep the existing prompt until a separate A/B tests any change.
- Folding the observer's system prompt into user text: on openai observers it measured no worse than the system path (S5). Haiku was not validly compared. Gate: phase 7 (h).
- **Reflection can broaden recall ranges.** When the reflector returns no group headings, reconciliation keeps one range spanning the folded groups. L2 preserved all 45 groups' endpoints in that span, not the 45 separate intervals. The Phase 4 recall lanes use an activated chunk, not a reflection.
- The phase 3 live run did not force a timeout or interrupt a provider request. Signal propagation and OM's timeout policy are covered by fake-clock tests. Provider-side cancellation is not measured.
- `claude-agent` activation replays the kept tail as checkpoint text, flattening tool structure for the ~2k retained tail (F20). The latest LT rerun saw 3 native IDs against a budget of 4, with 2 unattributable changes and no observed violations.
- Per-step history load grows with raw size (F5). Measured in S6.
- **Row-fact reads add hook latency in sessions with large attachments (P7-8).** For a new ID, OM calls `ctx.session.context`. OpenCode v2.4.3 decodes every visible row, including attachments (`store.ts:206`, `history.ts:202-218`). At 64 MiB, p95 was 141.05 ms in the original run and 115.12 ms in the column-allowlist rerun, with five samples each. The rerun's two-stratum slope was 1.62 × 10⁻⁶ ms/byte. Neither run saw attachment bytes in 1,000 real samples across 200 sessions. Defer event-sourced row facts until real usage shows sessions with large attachments.
- Base64 undercounts by about 3× against o200k in the 64 KiB stress sample (13,439 vs. 44,749 tokens). Base64-heavy results can delay observation.
- Coupling to OpenCode internals is limited to public plugin APIs (D9 chose message placement, so the `claudeCodeInstructions` option key is not used).
- iOS can use the OM RPC, but this phase does not ship an iOS renderer. Client behavior is unverified. `status` for a session ID that does not exist returns `rpc.internal`, not `null`, because the scope lookup throws (seen during I-3). The TUI only sends existing IDs. A client that keeps a deleted session ID gets an error, not a blank footer.
- Bus events reach every location's plugin instance (S4, F32); handlers check ownership first (§6.2).
- Storage does not offer compare-and-set. A replay detects overlapping writer nonces, but an instance with a loaded cache does not poll for other writers. Plugin cleanup drains admitted writes before it returns.
- The v1 log and flattened fork payloads grow with retained history. Creation-time placement assumes the stored times order an unindexed checkpoint relative to indexed units. Dense timestamp collisions can force partial inheritance, even though the tested compacted fork had full parity.
- **Prepared work can outlive a cancelled host call.** The Promise hook receives no signal. OM aborts on an owned failure event, checks the running row before writing newly observed chunks, and publishes only from a matching completed checkpoint. A late event can leave a buffered result or a dead preparation in the v1 log. It cannot supply a completed checkpoint.
- **Text tails count differently on the provider.** The 40% cap is a local estimate and cannot trim through the protected request. A single very large request or undercounted media can still overflow after compaction. OpenCode retries overflow once.
- **Text compaction serializes content.** Tool calls and the triggering request lose message structure on the compaction turn (L10). An older checkpoint cannot survive inside the new tail. OM must observe it or let the host summarizer handle it (F54).
- **Generate takes its own row read.** A concurrent generation reads the latest checkpoint without publishing it. It proceeds raw if history needs a rewind or fork seed. Warming activity is local to the session and resets on restart.
- **A phase 4 rollback cannot publish a pending preparation.** Older readers apply compaction activations already in the log, but skip unpublished preparations (A5). Let a primary request publish the matching checkpoint before downgrading.

## 12. Evidence log

- 2026-11-30 source investigation: three read-only investigators (context lifecycle, plugin API, Pi inventory) plus direct reads listed in §3.
- 2026-11-30 live probes on Bryan's Mac (F14). No files changed.
- The v2.4.3 source was read from a scratch worktree of `anomalyco/opencode` at tag `v2.4.3` (`4e517ca498`); recreate it from the tag.
- Phase 4. Run `node test/live/real/run.mjs` to reproduce the all-lane run. It starts v2.4.3 with an isolated configuration and the existing data directory. It archives its test sessions and writes a root summary, one summary per lane, and traces.
- Phase 4 review fixes. The live traces count freshness scans completed inside each timed `context` hook and record their summed elapsed time. These scans now use `limit: 2` to detect a same-sequence conflict from either writer. The lane summaries report the p95 and maximum per-hook scan time among hooks that ran a scan. These timings describe the fixture, not a before-and-after latency comparison.
- Phase 5. `node test/live/real/run.mjs` runs at most four lanes at once. Each phase 5 lane keeps a trace and a summary. Successful lanes also save the host checkpoint and verify the start of the stored recent text. The runner keeps background reuse as a probe, not an install requirement.
- Reflection and compaction. `node test/live/real/run.mjs --lanes L18,L18b` runs on the real host and uses Terra to buffer a reflection from the S5 corpus. L18 compacts, then uses ledger tool calls to activate a buffered S5 chunk and cross 40k. It compares the published basis with the held model request digest. L18b withholds the revert event and deletes a turn newer than the durable seed anchor before `/compact`. Its first new prompt crosses 40k without publishing the old reflection.
- Smoke at the same code SHA passed in `phase2/run-22frua/results.json`. It compares enabled requests byte-for-byte with recall-enabled `origin/main` and separately checks that recall is the only difference from disabled requests.
