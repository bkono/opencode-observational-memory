# S7. Can a native checkpoint keep the newest request raw?

S7 tests L4a and B33 on OpenCode v2.4.3. A `compaction` hook returns `result.native.messages` starting at `S7_KEEP`, with `metadata.keepID` and a numbered summary. The seed includes an executed `s7_fixture` tool call and its result. The test checks the provider request, not just the OpenCode context hook.

Run `node spike/s7-native/run.mjs` from the repository root. Pass case IDs to rerun a subset. The driver starts one private `opencode serve` per case, with at most four active cases. It isolates config, cache, and state and keeps the real data directory. C1 and C6 require existing logins. The driver does not copy credentials or sign in.

The API has no archived flag on session creation. The driver archives each tagged session before its first prompt and archives it again after each prompt admission because that endpoint unarchives it. On cleanup, the driver checks its session ID, tag, and scratch location before deleting. All eight sessions in the recorded run returned 404 after deletion. None remain archived. The Claude SDK transcripts in the dedicated probe project directory are not OpenCode sessions and were not deleted.

## Evidence

The final run is `~/.local/state/opencode-om/spikes/s7/run-HJpLF3/`. Paths below are relative to that directory. `results.json` indexes all cases. Each case has `hooks.jsonl`, `events.jsonl`, and `result.json`. Stub cases also have `stub.jsonl`. The event feed connected before the first prompt in every case. All eight cases recorded zero `session.compaction.delta` events and zero outbound summarizer prompts. C6 has no OpenCode HTTP body capture because the Claude Agent SDK handles its transport. Its own transcript records the input.

### C1. Manual compaction on OpenAI

**Setup and prediction.** Real `openai/gpt-6.1-sol`. Background off. Seed `S7_REQ`, compact manually, and send `S7_FOLLOW`. The follow-up should replay the structured tail.

**Observed: pass.** The HTTP request returned 200. Its body has `developer`, `user`, `function_call`, `function_call_output`, `assistant`, `user`, `assistant`, `user`. `S7_KEEP`, `S7_REQ`, and `S7_FOLLOW` occupy separate user items. The tool receipt is a function output. No checkpoint wrapper or `S7_DROP` appears. The hook saw one running row with reason `manual`.

**Files.** `C1/hooks.jsonl`, `C1/manual-rows.json`, `C1/follow-rows.json`.

### C2. Provider overflow

**Setup and prediction.** The `s7a/tight` stub rejects the first `S7_REQ` request with HTTP 400 and `context_length_exceeded`. Background off. The retry should keep the triggering request raw.

**Observed: pass.** The first request has `S7_DROP` and `S7_REQ`. After the 400, the retry returned 200 with `system`, `user`, `assistant`, `tool`, `assistant`, `user`. The retry omits `S7_DROP` and keeps the tool pair and `S7_REQ` as its final user message. The hook saw one running row with reason `auto`, not a distinct overflow reason.

**Files.** `C2/stub.jsonl`, `C2/hooks.jsonl`, `C2/trigger-rows.json`.

### C3. Automatic compaction at the ceiling

**Setup and prediction.** `s7a/tight` has a 24,000-token context and a 12,000-token buffer. The preceding response reports 11,850 input tokens. The next prompt crosses the ceiling. Background off. The first provider request for that turn should carry the raw trigger.

**Observed: pass.** The hook ran before the first `S7_REQ` send and saw one running row with reason `auto`. The only trigger request returned 200. Its shape is `system`, `user`, `assistant`, `tool`, `assistant`, `user`, `assistant`, `user`. It drops `S7_DROP`, retains the tool pair, and ends in a separate `S7_REQ` user message.

**Files.** `C3/ready-rows.json`, `C3/hooks.jsonl`, `C3/stub.jsonl`.

### C4. Background reuse

**Setup and prediction.** Background on. The stub reports 4,000 input tokens before `S7_GROW`, then 11,000 on the response to `S7_GROW`. The driver waits for precompute, then admits `S7_REQ` to cross the 12,000-token ceiling. The frozen window should lose rows that arrive after the precomputed prefix.

**Observed: fail, as predicted.** The only hook ran during `S7_GROW` with no running row and no reason. Its window ends with the `S7_GROW` user message. The later `auto` checkpoint has `s7: 1` and `S7_REQ` in `metadata.recent`, but its native window omits both the `S7_GROW` assistant reply and `S7_REQ`. The 200 trigger body ends at the `S7_GROW` user message and never sends the latest request.

**Files.** `C4/held-rows.json`, `C4/hooks.jsonl`, `C4/trigger-rows.json`, `C4/stub.jsonl`.

### C5a. Switch after a checkpoint

**Setup and prediction.** Manually checkpoint on `s7a/wide`, switch to `s7b/wide`, and send `S7_FOLLOW`. B should skip A's native window and receive the original raw rows.

**Observed: pass.** B's 200 body includes `S7_DROP`, the tool pair, `S7_REQ`, and `S7_FOLLOW`. It has no checkpoint wrapper. The restored `S7_DROP` distinguishes the original rows from A's saved window. The only hook ran on A with one running row, reason `manual`.

**Files.** `C5a/manual-rows.json`, `C5a/hooks.jsonl`, `C5a/stub.jsonl`.

### C5b. Switch triggers a new checkpoint

**Setup and prediction.** Seed on `s7a/wide` with a 60,000-character `S7_DROP`. The last A request body contains that text and `S7_TOOL_RESULT`. Switch to `s7b/tight` with a 12,000-token ceiling and no B usage anchor. B should write a checkpoint before its first primary send and replay its own native window.

**Observed: pass.** The hook ran on B with one running row, reason `auto`. The first B request is `system`, `user`, `assistant`, `tool`, `assistant`, `user`. It drops `S7_DROP`, keeps the tool pair, and sends `S7_REQ` as the final user message. It returned 200.

**Files.** `C5b/stub.jsonl` has both A and B bodies. See also `C5b/hooks.jsonl` and `C5b/trigger-rows.json`.

### C6. Manual compaction on Claude Agent

**Setup and prediction.** Real `claude-agent/haiku`. Background off. Seed `S7_REQ`, compact manually, and send `S7_FOLLOW`. The design expects `changed` or `fresh`, with catch-up.

**Observed: fail for native replay at the provider boundary.** The context hook had separate `user`, `assistant`, and `tool` messages. The new Claude SDK transcript instead has a single user message. Its `<conversation-checkpoint>` text blocks contain `S7_KEEP`, the serialized tool pair, and `S7_REQ`. `S7_FOLLOW` sits outside the checkpoint in the same user message. The follow-up succeeded. The compaction hook saw one running row with reason `manual`.

**Sync decision.** Inferred `fresh` with `start: 0`, not an instrumented decision label. The previous Claude transcript starts with `S7_DROP`. The post-compaction OpenCode request starts with `S7_KEEP`, so the first non-system group does not match. `SyncDecision.decide` in `claude-agent/sync/decide.ts` selects `fresh` for zero matching groups. The new transcript ID and checkpoint blocks independently show a new session with catch-up.

**Files.** `C6/hooks.jsonl`, `C6/claude-witness.json`, `C6/follow-session.json`.

### C7. Cross-provider compaction agent

**Setup and prediction.** Use C3's threshold with `s7a/tight` as the session model and `agents.compaction.model` set to `s7b/wide`. A cannot replay B's checkpoint, so it should compact again before it sends a primary request. C4 and C7 have a 45-second lane request deadline and process watchdog. The stub refuses work after 16 requests. The driver interrupts on the fifth compaction hook, after at most four native results.

**Observed: fail, as predicted.** B wrote four completed checkpoints before any trigger request reached A or B. The fifth hook hit the cap. The session stopped with `compaction.interrupted` and no trigger body. Every hook saw exactly one running row with reason `auto`.

**Files.** `C7/hooks.jsonl`, `C7/events.jsonl`, `C7/trigger-session.json`, `C7/stub.jsonl`.

## L4a consequence

The running-row discriminator held in every tested case. A running row meant a commit-time hook. `manual` separated manual compaction from `auto`, which covered ceiling, overflow, and switch-triggered compaction. The only background precompute hook had no running row. Its result published later without a second hook.

Keep B33 through a native window for commit-time compaction on the session's own provider and model, except `claude-agent`. Use the text path for background precompute (already excluded by D14), a different compaction model, and Claude Agent. Do not add a general provider-switch exception. C5a re-expanded the original rows on the target provider, and C5b established that a new checkpoint written on the target provider can replay there.
