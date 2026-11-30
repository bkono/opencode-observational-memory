# S2: OpenCode compaction override

## Question

What does OpenCode v2.4.3 do when a plugin sets `event.result = { summary, metadata: { keepID } }` in `session.hook("compaction")`? The override passes if the next primary request sees the intended history, no summarizer request goes out, and compaction does not repeat.

## Method

`run.mjs` uses `spike/lib/oc.mjs` to run OpenCode on `127.0.0.1:47330` with an isolated config, database, and XDG roots. Each case gets a scratch Git repository and a new session. All primary requests use `openai/gpt-6.1-sol` through the Codex subscription. The runner expects an authenticated scratch database at `~/.local/state/opencode-om/spikes/s2/runtime/db.sqlite`, signed into by the operator (the recorded run's database held a copied access token without its refresh token; it was deleted after the run and the copy was not authorized); it does not sign in or read the live service's database.

The plugin supplies the literal summary `OM-S2 pointer 1` and chooses the ID of the `S2_KEEP` user message. All cases set `compaction.keep.tokens` to zero, so the built-in text summarizer would not keep that row. The `S2_DROP` user message must leave active context but remain retrievable by ID. The plugin logs text and roles in both request hooks, hashes each standalone system part, and records HTTP requests and WebSocket sends. OpenAI can use either transport.

- **Manual.** Disable auto and background compaction. Change scratch `AGENTS.md` between the seed prompts, call `POST /api/session/:sessionID/compact`, wait for idle, and send the follow-up.
- **Automatic.** Seed with compaction disabled, then enable auto and leave background off. A numeric `buffer` below the input window makes the ceiling `min(input, context) - buffer` for this model. Set the ceiling 48 tokens above the last measured usage anchor and send a prompt whose text estimate exceeds that margin.
- **Background.** Set the ceiling 160 tokens above the seed usage anchor and enable both auto and background. Grow the session toward the ceiling, wait for the hook, and snapshot active context before sending the automatic trigger. This separates preparing the summary from publishing its checkpoint.

To rerun with an authenticated scratch database, run `node spike/s2-compaction/run.mjs`. The runner prints the path to a new evidence directory and checks the persisted checkpoint and request trace.

## Results

**Pass for all three cases on v2.4.3.** Each case produced one completed checkpoint with the supplied `keepID`, no summarizer request, and no repeat through the next short follow-up. The evidence directory is `~/.local/state/opencode-om/spikes/s2/run-CDBSsz/`. Paths below are relative to that directory.

| Trigger | Compaction hooks | Completed checkpoints | Summarizer sends | Primary sends | Evidence |
|---|---:|---:|---:|---:|---|
| Manual | 1 | 1 (`manual`) | 0 | 3 | `manual/hooks.jsonl:10-16`, `manual/after-compact.json`, `manual/after.json` |
| Automatic | 1 | 1 (`auto`) | 0 | 4 | `automatic/hooks.jsonl:10-18`, `automatic/ceiling.json`, `automatic/after.json` |
| Background precompute, then automatic reuse | 1 | 1 (`auto`) | 0 | 5 | `background/hooks.jsonl:10-23`, `background/ceiling.json`, `background/precompute-held.json`, `background/after.json` |

All primary sends used HTTP `POST https://api.openai.com/v1/responses`. Each trace also recorded one unrelated title request. The OpenCode v2.4.3 `chatgpt-token-sharing` credential uses this HTTP URL with ChatGPT subscription auth, not the legacy Codex OAuth URL (`packages/core/src/plugin/provider/chatgpt.ts:26-33,334-375`). The scratch runtime used cached access without copying a refresh token. The evidence contains no request headers or credentials.

### `keepID` and the next request

All three `after.json` files begin with the completed compaction row. Its `metadata.keepID` matches the seeded `S2_KEEP` ID in the corresponding `before.json` and the plugin's `supplied.metadata.keepID` in `hooks.jsonl`. Each `old-row.json` still returns `S2_DROP` by its raw message ID. The next `context` hook sees one `user` message with the checkpoint's own ID, not the retained messages' IDs. Its text contains `<summary>` with `OM-S2 pointer 1` and `<recent-context>` with the retained turns as `[User]` and `[Assistant]` text.

| Trigger | First primary messages after compaction | `<recent-context>` contents | Evidence |
|---|---|---|---|
| Manual | Checkpoint `user`, then `S2_FOLLOW` `user` | `S2_KEEP`, `TWO` | `manual/hooks.jsonl:14`, `manual/after-compact.json` |
| Automatic | Checkpoint `user` only | `S2_KEEP`, `TWO`, `S2_TRIGGER` | `automatic/hooks.jsonl:11-12`, `automatic/after.json` |
| Background reuse | Checkpoint `user` only | `S2_KEEP`, `TWO`, `S2_GROW`, `GROW`, `S2_TRIGGER` | `background/hooks.jsonl:13-17`, `background/after.json` |

Both automatic cases returned `THREE` on the trigger turn, and all three follow-ups returned `DONE` (`automatic/trigger.json`, `background/trigger.json`, and each `follow.json`). That shows the model acted on these short prompts. It does not establish that a trigger embedded in historical text has the same semantics as a live user message.

### Instruction system part

The standalone instructions part changed only in the manual case, where the test edited `AGENTS.md`. The pre-compaction request retained `S2_INSTRUCTIONS_V1` in `event.system` and carried the V2 update as an ID-less `system` message. The next request had V2 in the standalone instructions part and no inline update. The other system hashes matched (`manual/hooks.jsonl:7,11,14`). With no instruction edit, all hashes matched across automatic and background compaction (`results.json`, `systemBefore` and `systemAfter`).

## Changes to §6.7

- **A retained active request loses its message identity.** Saving `S2_TRIGGER` with `keepID` preserved its text, but the same-turn primary request contained it only inside `<recent-context>`. The checkpoint tells the model to treat that content as history. If OM must protect the active request as a separate actionable input, `keepID` alone is insufficient. The renderer constructs one checkpoint `user` message (`packages/core/src/session/runner/to-llm-message.ts:315-332`).
- **A background hook can run before the actual trigger, then never run at commit.** The only hook saw a prefix ending at `S2_KEEP`; it did not see `TWO`, `S2_GROW`, or `S2_TRIGGER` (`background/hooks.jsonl:13`). The API still showed no checkpoint at this point (`background/precompute-held.json`). The later automatic compaction reused the prepared result and reconstructed the tail up to the new checkpoint. The hook payload has no trigger discriminator. Treat background work as preparation against the prefix it received, not an opportunity to observe all units at commit. Disable `compaction.background` initially if OM requires a synchronous memory update for every committed checkpoint (`packages/core/src/session/compaction.ts:332-340,373-405,433-464`).
- **Unchanged instructions keep their hashes. Pending updates do not.** Compaction advances the instruction epoch and moves current instructions into the standalone baseline (`packages/core/src/session/projector.ts:1137-1141`, `packages/core/src/session/instruction-state.ts:126-138`). A compaction after an edit can change the request prefix even without an OM system edit.

The experiment only covers this model and these trigger sequences. It does not test provider switches, provider overflow, or repeated turns whose projected history stays over the ceiling.
