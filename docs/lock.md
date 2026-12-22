# Behavior lock: OM for OpenCode v2

Lock revision **L15** (2026-12-20). The source is Pi OM v2, `bkono/sbd-pi-extensions` `packages/pi-om-extension` at `07907d8`. Paths below are relative to that package.

Each row is one behavior of the source with its decision:

- **keep**: OpenCode must behave the same.
- **change**: new behavior, stated in the row.
- **drop**: not built.

The ref column names who decided:

- **H** is the handoff's list of behaviors to preserve (Bryan, `sbd-mastra-factory/docs/om-opencode-handoff.md`).
- **D#** is a decision in `docs/plan.md` §2 and §10.
- **P** is proposed and still needs Bryan's call. It is built only after he decides.

Changing a locked row takes Bryan's decision, recorded as a new revision (L2, ...) at the bottom.

Every kept or changed row gets a behavior test in this repo that names the row (`B12: ...`). The pin column lists the Pi test that pinned it in the source.

## Thresholds

| # | Behavior | Pi source | Decision | Ref | Pi pin |
|---|---|---|---|---|---|
| B1 | Default activation threshold: 30,000 pending message tokens. | `src/config.ts:14-83`, `engine.ts:103,112` | keep by default. Configured agents can raise the activation threshold (B70). | H, D18 | `units.test.ts:76` |
| B2 | Buffer interval 6,000 tokens (1/5 of B1), halving to 3,000 once pending ≥ B1 − 1.1 × interval. | `engine.ts:129-138` | keep | H | `units.test.ts:211` |
| B3 | Activation keeps a ~2,000-token raw tail (Mastra projected-removal math). | `engine.ts:188-225` | keep | H | `units.test.ts:231` |
| B4 | Observation blocking backstop at 60,000 (2 × B1). | `engine.ts:114` | keep | H | `runtime.test.ts` "blocks only at blockAfter" |
| B5 | Reflection: background from 20,000 observation tokens, activation at 40,000, blocking at 44,000. | `engine.ts:237-277` | keep | H | `units.test.ts:245` |
| B6 | The observer sees about 1,000 tokens of prior observations, truncated so 🔴 and ✅ lines are kept. | `observer.ts:77`, `upstream/truncate.ts` | keep | H | `parity.test.ts` |
| B7 | Tool results are capped at 5,000 tokens in the observer transcript. String argument preview 400 chars, argument JSON 2,000 chars, reasoning 2,000 chars. | `transcript.ts:29-31,167` | change (L16): a top-level string `prompt` argument is a brief written for another agent or model. It is rendered on its own transcript line with its own 6,000-char budget, after the other arguments, which keep the 400 and 2,000 limits. The observer is told to write one short line per delegated agent: launch description, session ID and exact owned paths for a writer, description, session ID and the commit, range or question for a read-only agent, what the agents must coordinate on, and the model and shared boundaries once per batch (L18). | H | `transcript.test.ts` |
| B8 | The thresholds in B1 to B4 are scaled per model so they hold in provider tokens. | `config.ts:85-118`, `docs/token-calibration.md` | **deferred (L3):** no calibration; every model uses a factor of 1, so thresholds apply to OM's local counts as is (D15). Revisit only with real-world measurements from a working system. Pi's fixture-derived factors did not hold up in real use. | H (recalibration allowed), plan §6.5 | `token-calibration-*.test.ts` |

## Observation lifecycle

| # | Behavior | Pi source | Decision | Ref | Pi pin |
|---|---|---|---|---|---|
| B9 | Coverage is tracked by message id, never by timestamp. | `runtime.ts:116-125` | keep (OpenCode stored message ids) | H | regression set |
| B10 | Pending tokens are summed over observable units not yet observed. Unbuffered tokens exclude units covered by live buffered chunks. | `engine.ts:96-101` | keep | H | `units.test.ts` |
| B11 | A buffered chunk is live only while every unit it covers is present. Otherwise it is stale and its units are buffered again. | `engine.ts:167-170` | keep | H | regression R1 |
| B12 | Buffering runs in the background on the whole safe prefix of unbuffered units, one call in flight at a time. It is never awaited below B4. | `runtime.ts:716-758` | keep | H | `runtime.test.ts` P1 and P3 |
| B13 | The safe prefix is the longest prefix with no open tool call. A new user or assistant unit clears open calls, and calls on aborted or errored responses are ignored. | `engine.ts:144-158,46` | keep | H | regressions 2 and 2b |
| B14 | A unit is read if it is assistant output or an assistant unit follows it. Unread units are never activated. | `runtime.ts:566-584` | keep | H | regression 7 |
| B15 | Activation is a swap with no model call. Ready chunks activate in order and stop at the first chunk covering an unread unit. The count follows Mastra's projected removal toward pending − B3. | `runtime.ts:675-714`, `engine.ts:173-225` | keep | H | `units.test.ts:231` |
| B16 | Step order: skip buffering when band activation is possible, else maybe buffer; activate at ≥ B1; block at ≥ B4 unless backed off; then decide reflection. | `runtime.ts:359-391` | keep | H | `runtime.test.ts` |
| B17 | Blocking observation: wait up to 60 s for in-flight buffering, activate everything ready, then observe the remaining read units in about 12k batches at safe boundaries, 4 in parallel. | `runtime.ts:834-896` | keep | H | `runtime.test.ts` |
| B18 | Buffered observers see earlier buffered chunks (`combineObservationsForBuffering`). | commit `674934d` | keep | H | regression `:376` |
| B19 | Observer and reflector continuation metadata. | commit `c851956` | change: neither buffered nor synchronous calls request, carry forward, or use model-written task and response hints. | D17, L12 | regressions `:290`, `:300` |
| B20 | The observer instruction labels host-injected messages and keeps its own job out of current-task. | `observer.ts:34-41`, `870db6d` | change: label OpenCode's host-injected rows. Task-specific guidance is retired with the extractor. | D17, L12 | n/a |
| B21 | Pi `!cmd` bash entries are not observable and stay raw permanently. | `runtime.ts:566-584` | change: OpenCode shell messages are ordinary units and are observable. The Pi limit came from Pi's context-edit rules, which OpenCode lacks. | plan §6.1 | regression 1 |
| B22 | Images go to observers whose model accepts images, up to 8 per call. | `observer.ts:27` | change: `generate.text` takes text only (F13), so images appear as placeholders naming mime and file. Revisit if S5 adopts the Effect path. | D7 | `parity.test.ts` |
| B23 | Temporal markers: a reminder line goes before any user message that follows ≥ 10 minutes of silence, computed over the full history. The observer transcript shows the same line. | `runtime.ts:133-147,324-332` | keep | H | `parity.test.ts` |
| B24 | The observer's thread title renames the session unless the user named it. | `runtime.ts:814-826` | drop: OpenCode generates titles natively, and a second writer would fight it. | Bryan (L5) | n/a |

## Reflection

| # | Behavior | Pi source | Decision | Ref | Pi pin |
|---|---|---|---|---|---|
| B25 | The reflection decision table: activate a buffered reflection at ≥ 40k, block at ≥ 44k with none buffered, and start buffering from 20k. | `engine.ts:237-277` | keep | H | `units.test.ts:245` |
| B26 | A buffered reflection slices the existing reflection plus the oldest active chunks up to 20k, targeting 0.75 × the slice. A synchronous reflection takes everything, targeting 40k. | `runtime.ts:931-1100` | keep | H | `runtime.test.ts` |
| B27 | Compression levels 1 to 4: take the first result under the target, else the smallest. Degenerate or empty output skips the level. | `reflector.ts:80-134` | keep | H | `parity.test.ts:97` |
| B28 | A buffered reflection is discarded unless its base reflection is current and every chunk in it is still active. | `runtime.ts:1011-1015` | keep | H | `parity.test.ts:203` |
| B29 | Reflection keeps group provenance (`reconcileObservationGroupsFromReflection`), so recall ranges survive. | `reflector.ts:117` | keep | H | `parity.test.ts` |

## Projection and cache

| # | Behavior | Pi source | Decision | Ref | Pi pin |
|---|---|---|---|---|---|
| B30 | Memory is rendered as one OM block with observations and continuation state. | `context.ts`, `runtime.ts:279-356` | change: replace the two model-written fields with read-only host state when needed (B69). Keep D9 message placement and the observation and recall instructions. | D9, D17, L12 | `parity.test.ts:43,65` |
| B31 | A continuation reminder goes immediately after the OM block whenever memory exists. | `runtime.ts:352-355` | keep placement. Remove the instruction to follow a suggested response. | D17, L12 | `parity.test.ts` |
| B32 | Units covered by activations are omitted from the request. | `runtime.ts:305-323` | change: the omission is request-local, recomputed every call from stored state, instead of Pi `context_edit` entries. An activation applies only after its record is stored. | D3, plan §6.2 | regression 6 |
| B33 | The newest user request stays raw even after it is observed. Its omission waits until a newer request exists. | `runtime.ts:156-164`, `281e9c4` | keep except on a compaction turn. OpenCode renders the newest request as text inside the checkpoint. OM always returns a text `summary` with `metadata.keepID`, never `result.native`. | H, L10 | regression `:316`, S7 |
| B34 | The prompt prefix changes only on activation, reflection, or a day rollover while memory exists. Between them OM's projection of appended host history is append-only. | `runtime.ts:587-604,1106-1156` | keep. Host changes do not replace the frozen snapshot between these boundaries. | H, D17, L12 | `prefix-signal.test.ts:96` (property) |
| B35 | One run-start activation plus deferred edits changes the prefix on one request, not two. | `c5c0ffc`, `fb6d528` | keep | H | regression A2 |
| B36 | At run start, activate on a provider change, on idle ≥ the cache TTL, or at ≥ B1, in that order. | `runtime.ts:617-673` | keep | H | `runtime.test.ts` P5, "provider change" |
| B37 | The cache TTL is the model's prompt-cache lifetime, else Mastra's `activation-ttl.ts` table. Idle cache warming counts as activity. | `upstream/activation-ttl.ts:84-103`, `runtime.ts:532` | change: the TTL comes from OpenCode `model.cache.ttl`, else the table. Activity includes OpenCode warming requests OM shapes. | plan §6.5 | `runtime.test.ts` |
| B38 | A `context:prefix` signal is emitted for pi-hashline-readmap's stale-mask gate. | `runtime.ts:482-492` | drop: no consumer in OpenCode | plan | `prefix-signal.test.ts` (the property in B34 is kept) |
| B39 | Requests from OpenCode's own `generate` path (goal judge, cache warming) get the same projection. | n/a (Pi has no equivalent) | change: new | plan §6.4, F23 | new |
| B40 | Messages that are not units (instruction updates, the goal reminder) are never omitted and keep their relative order. | n/a | change: new, OpenCode-specific | plan §6.3, F6 | new |
| B69 | A read-only host snapshot accompanies active observations. | n/a | change: at activation, reflection, and day rollover, snapshot the active objective if OM omitted its only visible copy and the latest completed `todowrite` input if OM omitted its owner. Persist the snapshot at that boundary and label it as historical. Later goal and todo messages supersede it. Leave out empty state and child sessions. | D17, L12 | new |
| B70 | A primary agent can override when ready observations replace raw history. | n/a | change: use the matching request agent's optional higher threshold, and optionally apply B36 only on the first primary request of a new host execution. Background work keeps the Mastra cadence. For a configured agent, the 60k observation backstop applies to unbuffered backlog. Near the model limit, estimate visible input, including pinned raw units, passthrough messages, and the rendered goal and todo snapshot, and publish even mid-run. | D18, L13 | `activation-profile.test.ts`, `host-state.test.ts`, L20 |
| B72 | A primary agent can set an optional mid-turn trigger for the emergency path beside its activation threshold and wake-only setting. | n/a | change: add per-agent `midTurnTokens`, an integer at least 30,000 and not below that entry's `pendingTokens`; an invalid entry is ignored. When estimated visible input, including the system prompt and tool definitions, reaches the lower of the model-window limit and `midTurnTokens` less estimated overhead (or `midTurnTokens` alone without a window), the existing emergency path runs. It is a trigger, not a guaranteed maximum: the decision is recomputed every request with no cooldown, so when active memory, overhead and pinned or unread input already sit near it, each new read unit can trigger another mid-turn observation and publication. Changing the emergency policy needs the owner's decision. It applies to any enabled agent with an activation profile, wake-only or not; omission leaves today's behavior. | D20, L15 | `activation-profile.test.ts` |
| B73 | Skill text the model loaded stays usable after OM omits the load. | n/a | change: the host snapshot (B69) also carries the text of each successful `skill` tool result whose raw load OM has omitted, one copy per skill, newest load winning. It is rendered word for word in a `<loaded-skills>` section of the OM block and says the skill is still loaded. A skill whose newest load is still raw is not stored. `options.skillTokens` bounds skill text, default 16,000 estimated tokens and 0 for off. The budget runs over every load, newest first, raw or omitted. What is kept is always the newest loads that fit. Loads past the budget are dropped once OM omits them, and the block names them as not kept there and says to load one again before applying it unless its full text is still visible elsewhere. Only its own reload is certain to bring a dropped skill back. Its text is not stored, so room that opens later restores it only while its original load is still in the request, which is no longer the case after a host compaction. A text checkpoint flattens the tail it keeps, so at compaction preparation every load is treated as omitted: those within the budget are stored and the rest are named as dropped. The section is rewritten only at the existing prefix boundaries. Agents with an activation profile count it toward the safety limit (B70, B72). | D22, L17 | `host-state.test.ts` |

## Models and failure handling

| # | Behavior | Pi source | Decision | Ref | Pi pin |
|---|---|---|---|---|---|
| B41 | The observer and reflector take the first available candidate from a fixed chain, with an override placed first. | `models.ts` | change: chain `openai/gpt-6.1-terra#medium`, `openai/gpt-6-luna#medium`, `openai/gpt-5.6-luna`, `claude-agent/haiku`. Override is plugin option `model`. Zen excluded. | D6, D7 | `units.test.ts:158,174,182` |
| B42 | Calls stream (Codex OAuth). Each attempt has a 120 s timeout. | `models.ts:84-93,145` | keep (`generate.text` folds a stream, F13) | H | n/a |
| B43 | Transient errors retry on the same model at 1 s and 4 s, then fail over to the next candidate. An unparseable or degenerate result also fails over. | `models.ts:80-82`, `observer.ts:157-186` | keep | H | `parity.test.ts:118,178` |
| B44 | Failures back off per kind (buffer, block, reflect): 60 s doubling to 15 min, reset on success. A failure never fails the user's turn. | `runtime.ts:109-110,606-615` | keep | H | regression 8 |
| B45 | With no model available, new observer work stops and existing memory is still injected. | `runtime.ts:191-192,543-555` | keep | H | regression 3 |
| B46 | Failover is visible (an event plus a status warning). | `0191d1f` | keep | H | `parity.test.ts:248` |
| B47 | Reasoning effort is medium on OpenAI reasoning models and unset on Anthropic. | `models.ts:84-93` | change: expressed as the model ref variant (`#medium`) | D7 | n/a |

## Recall

| # | Behavior | Pi source | Decision | Ref | Pi pin |
|---|---|---|---|---|---|
| B48 | `om_recall({range} \| {query})`. A range returns an inclusive slice. A query is a case-insensitive substring match, newest first, up to 5 hits with ±1 neighbour each. | `recall.ts` | change: keep inclusive comma-segment ranges. Show up to five newest matching passages with same-part context instead of neighbouring units. Expand a single rendered part by unit id, part and offset. | H, L8, L19 | `recall.test.ts` |
| B49 | Recall caps: 20k tokens total, 8k per tool result, 4k chars of reasoning. | `recall.ts:7-8,28` | keep. Queries and part pages also fit inside the host's byte and line preview. Search only the first 2k reasoning characters. | H, L19 | `recall.test.ts` |
| B50 | Recall reads the full raw history, including omitted units. | `recall.ts` | change: read the last hook transcript through the shared renderer. For older history return visible ids and host read/search pointers (direct or Code Mode, `sqlite_fts` on, at most 50 messages per read). | D4, D10, L8, L19 | `recall.test.ts` |

## History changes and scope

| # | Behavior | Pi source | Decision | Ref | Pi pin |
|---|---|---|---|---|---|
| B51 | Going back in history (Pi `/tree`) restores that point's memory. Background results from the old history are dropped. | `runtime.ts:251-261`, `state.ts:107` | change: anchored records and history-first rewind. The revert event only accelerates detection (plan §6.8). **Gated:** history alone restores the revert-point block before the next projection (event never delivered). Revert to an unindexed checkpoint window is detected from history with the event withheld. | D3, H, L8 | regression 4 |
| B52 | A fork carries the memory of its fork point. | branch replay | change: copy and remap in the `fork` hook. Full parity through fingerprints. The partial fallback applies only if they collide. **Gated:** a compacted fork projects the source's block at the fork point. Compact then fork before the next OM write carries the source memory. | H, L8 | new |
| B53 | OM never runs in subagent sessions. | pi-minions path filter, `subsessions/manager.ts:35-44` | change: checked inside OM by session identity (`parentID`). `om_recall` is removed for subagents. | H | new |
| B54 | Raw history is never deleted, only omitted from the model's context. | design | keep (host rows; compaction never deletes) | H, D4 | n/a |

## Compaction

| # | Behavior | Pi source | Decision | Ref | Pi pin |
|---|---|---|---|---|---|
| B55 | OM owns compaction. Memory is brought up to date first, the kept tail starts at the first unobserved unit, the summary is a pointer to memory, and no second summarizer runs. | `index.ts`, `runtime.ts` (`session_before_compact`) | keep through the `compaction` hook `result` with `metadata.keepID`. Manual `/compact` included. The install docs require `compaction.background: false`, so the hook runs at commit time (L5, from proposed L4b). | D5, Bryan (L5) | regression 6, R2 |
| B56 | A cancelled compaction writes no activation. Its observations stay buffered under B15. | `runtime.ts:411-414,425-426,878,1135-1143` | keep | L9, P5-3 | regression 6 |

## State

| # | Behavior | Pi source | Decision | Ref | Pi pin |
|---|---|---|---|---|---|
| B57 | State is versioned records (chunk, activation, reflection), and active memory is replayed from them. | `state.ts:16-209` | change: records in `ctx.storage`, each anchored to the newest unit present at write time | D3 | `runtime.test.ts` restart |
| B58 | A restart restores the identical OM block. | `runtime.test.ts` | keep | H | `runtime.test.ts` |
| B59 | No migration from older OM state. | D1 (Pi) | keep (old OpenCode OM state is not read) | D2 | n/a |

## Visibility and configuration

| # | Behavior | Pi source | Decision | Ref | Pi pin |
|---|---|---|---|---|---|
| B60 | A footer status line: pending/threshold, memory/40k, paused reason, in-flight work, last failure or fallback. | `runtime.ts:1209-1233` | change: `ctx.rpc` plus the `prompt.footer.status` TUI slot. Desktop pill deferred. iOS gets the RPC only. | L11, P6-2 | `activation-ui.test.ts` |
| B61 | Transcript rows for activation (`✓ Activated N observations…`) and reflection (`◆ reflection generation N`). | `ui.ts:30-62` | drop (L3): no toasts or per-event notices; the status footer (B60) is the only visible surface. | Bryan | `activation-ui.test.ts` |
| B62 | `/om` and `/om observations`. | `index.ts` | change: TUI-only slash commands. `/om` opens a status dialog. `/om observations` opens the active observations panel. | L11, P6-2 | n/a |
| B63 | `PI_OM_DISABLE=1` disables OM. | `config.ts:79-81` | change: `OPENCODE_OM_DISABLE=1` disables OM hooks and tools. The RPC remains registered and reports `paused: disabled`. | D6, L11 | n/a |
| B64 | `PI_OM_TRACE=path.jsonl` writes the event trace. | `runtime.ts` | change: `OPENCODE_OM_TRACE`. It is a debugging aid, not a behavior knob. | Bryan (L5) | n/a |
| B65 | `PI_OM_MODEL` overrides the model. | `config.ts:79` | change: plugin option `model` | D6 | n/a |
| B66 | `PI_CACHE_RETENTION=long`. | `runtime.ts:532` | drop: OpenCode configures cache TTL per model | plan | n/a |
| B67 | A version gate refuses to run on a host too old for safe activation. | `index.ts:27-56` | change: refuse on OpenCode older than 2.4.3 (the source this lock was built against) | plan | n/a |
| B71 | A global `enabled` option (omitted means true), with an optional `activationByAgent.<agent>.enabled` override, turns OM off for requests whose agent is not enabled. `OPENCODE_OM_DISABLE=1` still wins. When off, a session with no published memory and no completed matching preparation leaves `context` and `generate` messages untouched and removes `om_recall`, and starts no observer or reflector call or record. An off session derives one effective read-only snapshot from the stored snapshot and current ordered host rows, applying a completed matching preparation in memory without persisting; the off projection, status facts, status visibility, and `observations` all use it. With published memory or a completed matching preparation the session keeps the read-only projection and `om_recall`, merging prepared observations with any older active section, with no new work or record; status reports that effective memory and observations returns the text the request showed. Enabled status behavior is unchanged. Off primary `context` refreshes the recall view, while an auxiliary `generate` does not replace it. Off primary `context` and off `compaction` retire in-flight work and still run the history-first revert reconciliation, writing only a rewind record when needed; compaction then leaves `event.result` unset. Compaction and the status RPC use `host.agentOf` first, then the agent remembered from the last `context` or `generate` request, then the global default. Status returns null without effective memory and pauses as `disabled` with the agent name when memory exists. A visible policy change, meaning an enable flip or a different off agent name, publishes a status change, including a null status when hidden. The next enabled request catches up, including from a host compaction summary and its visible messages. Fork handling is unchanged, and subagents never run OM. | n/a | change: new | D19, L14 | `agent-enable.test.ts`, `revert.test.ts`, `rpc.test.ts` |

## Upstream code

| # | Behavior | Pi source | Decision | Ref | Pi pin |
|---|---|---|---|---|---|
| B68 | Prompts, parser, thresholds, activation TTL table, date utils, observation groups and truncation are vendored verbatim from `@mastra/memory` with Apache-2.0 headers, plus a drift check. | `src/upstream/*`, `scripts/upstream-diff.mjs` | change: vendored fresh from the current `@mastra/memory`, not copied from Pi. The drift check covers the parser and thresholds too, not only the prompts. | plan §5 | `upstream-diff.mjs` |

## Revisions

- **L1** (2026-11-30): initial lock. Open P rows: B24, B61, B62, B64 (B61 resolved in L3).
- **L2** (2026-11-30): B30 placement decided by D9 (Bryan required a behavioral measurement; the A/B in plan §7.2 chose message placement).
- **L3** (2026-11-30, Bryan): B8 deferred (no calibration; factor 1 until real-world testing). B61 dropped (no toasts).
- **L5** (2026-11-30, Bryan): L4b accepted: require `compaction.background: false` (B55 kept whole). B24 dropped, B62 deferred to phase 6, B64 kept as `OPENCODE_OM_TRACE`. No proposed rows remain except L4a.
- **L6** (2026-11-30, Bryan): B11 requires an unchanged content revision as well as presence. An activated unit stays omitted even if its content later changes (Pi parity).
- **L7** (2026-11-30, Bryan): L6 withdrawn. Its premise (OpenCode rewrites settled rows under the same id) was false: v2.4.3 assigns each step a new assistant id and never rewrites a settled row (see plan F36). B11 is presence-only again. Activation stays permanent (Pi parity).
- **L8** (2026-11-30, Bryan):
  - **B51.** Gate on the history-alone test. Rows are deleted before the next request (`session/session.ts:178-179`, `session/projector.ts:1150-1166`).
  - **B52.** Full parity through fingerprints. The partial fallback applies only if they collide.
  - **B50.** Recall reads the last hook transcript through the observer's renderer. The older-history pointer names `opencode.session.read`, which is Code Mode only and returns at most 50 messages per call.
  - **B48.** Comma-segment ranges are accepted.
- **L9** (2026-11-30, phase 5 lead): B56 prohibits activation on cancel, not buffering. Pi keeps completed observations in the buffer without publishing them under the cancelled compaction (P5-3).
- **L10** (2026-11-30, phase 5 lead): L4a resolved. Use text checkpoints everywhere (P5-11). In [S7](../spike/s7-native/README.md), C1 to C3 and C5b replayed native windows on the writing model. C4 lost rows when OpenCode reused a background result. C6 showed Claude Agent flattening the request, and C7 looped with a different compaction model. In C5a, the destination provider could not replay the window and loaded the original raw history. Text avoids re-exposing raw history on provider switches.
- **L11** (2026-11-30, phase 6 lead): B60 ships a TUI footer and RPC. The desktop pill is deferred, and iOS gets the RPC only. B62 ships `/om` and `/om observations` in the TUI. B63 keeps the RPC registered while disabled so it can report the pause (P6-2). B61 still forbids toasts and per-event notices.
- **L12** (2026-12-05, Bryan, revised in PR #11 review): retire observer and reflector task and response hints (B19, B20, B30, B31). Persist historical goal and todo snapshots at the existing prefix boundaries (B34, B69). Exclude children because their state changes between those boundaries. B40 still preserves the original reminder. Old v1 records remain readable, and OM ignores the legacy fields.
- **L13** (2026-12-05, Bryan): add opt-in, per-agent activation (B70). Keep the default lifecycle and thresholds. With wake-only activation, buffer observations and reflections without rewriting the prefix during the execution, unless the model approaches its context limit. Host compaction remains a separate fallback (B55).
- **L14** (2026-12-20): Bryan decided a global `enabled` default (omitted means true) plus an optional `enabled` override in `activationByAgent` for each agent. The lead, modeled on the Pi `/om:toggle`, decided the off semantics for cases 1 to 5 (B71): a session without published memory or a completed matching preparation passes messages through untouched and loses `om_recall`; one with published memory or a completed matching preparation keeps a read-only projection and recall without new work or records. Off projection, status visibility, status facts and observations share one effective read-only snapshot built from the stored snapshot and current ordered host rows, with a completed matching preparation applied in memory; enabled status stays unchanged. Off primary `context` refreshes recall and off primary `context` and off `compaction` retire in-flight work and still reconcile history-first reverts; compaction yields to the host; the next enabled request catches up; fork handling stays as it is. Compaction and status prefer the host's stored session agent, then the last request agent, then the global default. A visible policy change publishes a status change, including null when hidden. Subagents never run OM.
- **L15** (2026-12-20, Bryan): add optional per-agent `midTurnTokens` beside `pendingTokens` and `atWakeOnly` (B72, D20). It triggers the existing emergency path when visible input including the system prompt and tool definitions reaches the lower of the model-window limit and `midTurnTokens`, less overhead, with `midTurnTokens` alone when the window is unknown. It is a trigger, not a guaranteed maximum, and the decision has no cooldown: with little headroom left, each new read unit can trigger another mid-turn observation and publication. Changing the emergency policy needs the owner's decision. An omitted value keeps today's behavior, and any enabled agent with an activation profile uses it, wake-only or not.
- **L16** (2026-12-20, Bryan): the observer keeps who owns which paths when the assistant delegates (B7, D21). A lead session lost them twice. Every brief was longer than the 400-char argument preview, so the observer saw only its opening, and it then folded a batch of agents into one line without paths. The lead recovered them with broad `om_recall` searches. A top-level string `prompt` argument now reaches the observer on its own transcript line, up to 6,000 chars, where other arguments cannot crowd it out. A custom instruction asks for one observation per delegated agent with its launch description, model and session ID where shown, a one-clause task and every boundary the brief sets, paths copied exactly. Both parts are needed: replayed on recorded dispatches, the longer preview alone changed nothing and the instruction alone kept fewer paths than the two together. The rule keys on the argument name, not a tool name, so it follows any harness's delegation tool. It therefore also applies to a tool that takes a `prompt` without delegating, such as image generation: that prompt gets the same line and budget. A call with no top-level string `prompt` renders exactly as before. `om_recall` shares the renderer, so a recalled brief gets the same 6,000-char preview, within recall's overall response cap. The reflector is unchanged and may still condense these lines.
- **L17** (2026-12-21, Bryan): keep loaded skill text in context through activation, and age it out under a budget instead of dropping it at once (B73, D22). In two lead sessions the memory kept only that a skill was loaded, the lead reloaded 11 and 41 skills after replacements, and the owner's earlier failures were a skill's method not being followed once its text had left context. Replayed on those sessions' recorded loads at 16,000 tokens, the kept text was 12k to 14k tokens, nothing aged out, and every reload was of a skill already kept. The observer and reflector are unchanged. Guides read with a shell or read tool are not skills and are not kept. Kept text stays in view after an activation, so it adds up to `skillTokens` to the remainder a mid-turn trigger must clear. Review reproduced repeated mid-turn activations with the default budget on a 64k-window model set to a 30,000 trigger, holding about 15k of skills, 8k of observations and a 10k pinned request. That is the existing no-cooldown policy (L15) meeting a trigger below the remainder, and it is the owner's to change.
- **L18** (2026-12-21, Bryan): shorten the delegation records from L16 (B7, D21). In a lead session with 34 delegated agents, lines about delegated agents were 28% of active memory: 31 launch lines at a median of 565 chars, plus 51 follow-up and result lines. Each launch line retold the brief and repeated the model and the batch's shared rules. The instruction now asks for one short line per agent. A writer gets its launch description, session ID and exact owned paths. A read-only agent gets its description, session ID and the commit, range or question. A follow-up gets what changed. What the agents must coordinate on is kept: ownership exclusions, what the assistant said it would supply or run, names or signatures one agent provides for another, and what an agent may or may not run. A shared boundary and each distinct model are stated once per batch with the agents they apply to. Implementation steps, reading lists, routine check recipes and repeated background are left out. Replayed on three recorded dispatch moments with 17, 3 and 4 agents, median output fell 44%, 44% and 20% in raw characters, with every owned path and session ID still exact. A first wording that kept a boundary only when it was specific to one agent cut more, but review showed it dropped contracts shared by several agents and which check an agent was permitted to run.
- **L19** (2026-12-21, #19): Replace B48's whole-unit query results and ±1 neighbours. A real hit began at byte 52,107 beyond a 51,200-byte preview. Even one matching unit could exhaust OM's own cap before the matching parallel read. Match within individual rendered bodies, not across parts or on renderer headings. Return whole excerpts newest first, label the speaker or tool call, disclose omissions and offer a paged expansion of that part. Repeated queries can fill all five slots with earlier recall output, so `om_recall` calls and results are fallback matches only. No ranking of instructions or decisions. A plain range remains the broader chronological read. See plan §6.6 for bounds and fallback behavior.
- **L4, original proposal.** S2 (F33) showed what OpenCode's native compaction does to two kept rows.
  - **L4a, B33 (the newest request stays raw).** The *tested* path, a text `summary` plus `metadata.keepID`, renders the kept tail as text inside the checkpoint, including the triggering request. S2 saw this on every trigger it tested: manual `/compact` with auto and background off, automatic, and background reuse. No compaction setting changes it.
    - **Untested candidate:** a compaction `result.native` window. OpenCode replays `native.messages` as real messages instead of the summary (`runner/to-llm-message.ts:303-307`), so OM could place the raw kept tail there.
    - **Its limit, from source:** a native window only replays on the provider and model that wrote it. On any other model, history skips it and falls back to the previous compaction (`session/history.ts:47-53`). So a checkpoint written before a provider switch cannot carry the tail across it. Whether the switch can trigger a *new* checkpoint written on the new model, which would replay there, is open. Its behavior with background reuse is also unknown.
    - **Before L4a is decided:** phase 5 spikes it (plan §7, S7).
    - **Proposed, pending S7:** keep B33, adding "except on a turn where native compaction runs and the native window cannot carry the tail (provider switch, or wherever S7 shows it fails)".
  - **L4b, B55 (memory is up to date before compaction).** Only background precompute breaks it: the hook runs on an earlier prefix and its result is reused at commit, so later units enter the checkpoint unobserved. With `compaction.background: false`, automatic compaction runs the hook at commit time (S2's automatic case ran that way) and B55 holds. Because OM supplies the result, there is no summarizer to wait on, so the cost is only OM's own blocking observation on that turn.
    - Option 1: keep B55, with "except when OpenCode reuses a background precompute".
    - Option 2: keep B55 unchanged, and require `compaction.background: false` in the install docs (a plugin cannot set it).
    - Recommendation: option 2, because it keeps the row whole at a small, rare cost.

  `compaction.auto: false` is not offered. It does not help B33 (manual compaction still flattens the tail) and it disables overflow recovery (D5). L5 and L10 resolve L4b and L4a, respectively.
