# S4: fork identity and revert delivery

## Question

Can OM identify a stored message after a fork, and can it invalidate records after a committed revert without another location writing the same state?

## Method

`node spike/s4-fork-revert/probe.mjs` runs OpenCode v2.4.3 on `127.0.0.1:47332`. It uses two scratch Git repos, a private config and SQLite database, and tiny prompts on `openai/gpt-6.1-sol`. The recorded run (`run-21hrMl`) seeded its scratch database by copying the active OpenAI OAuth access token, with the refresh token removed, from the owner's OpenCode database. That copy was not authorized and is removed from the probe. The scratch database was deleted after the run. To rerun, set `OM_S4_DB` to an OpenCode database you signed into for this probe; the probe copies no credentials.

The probe requests the oldest-first HTTP message list and checks its IDs against `session_message` in the scratch database. It compares each eligible source row to the copied row at the same position by type and a SHA-256 hash of the content. The assistant content includes tool call IDs. It records the list index and SQLite `seq` separately. The plugin logs hook inputs, `ctx.session.get`, `ctx.session.context`, and typed bus deliveries in `plugin.jsonl`.

The verified run is `~/.local/state/opencode-om/spikes/s4/run-21hrMl/`. All evidence names below are relative to that directory. `result.json` summarizes the run.

## Fork identity

The three requested shapes map exactly in the stored transcript. The `mapping-*.json` files include source and fork IDs, indices, sequence numbers, and hashes.

| Shape | Boundary reported by `session.get` | Evidence |
| --- | --- | --- |
| Full | `through` the last stored source row | `source-settled.json`, `fork-full.json`, `mapping-full.json` |
| Before | `before` the specified source message. The boundary row is excluded. | `fork-before.json`, `mapping-before.json` |
| Fork of a fork | `through` the last row of the immediate parent, not the original session | `full-awake.json`, `fork-nested.json`, `mapping-nested.json` |
| Full while a tool runs | `through` the unfinished assistant row, but that row is not copied | `source-running.json`, `fork-in-flight.json`, `mapping-in-flight.json` |
| Full after compaction | `through` the last stored row. The fork copies rows from before the checkpoint too. | `after-compaction.json`, `fork-compacted.json`, `mapping-compacted.json` |

- `fork.sessionID` identifies the immediate source. `parentID` is absent. `session.forked.data` carries the destination `sessionID`, source `parentID`, and boundary. The `fork` hook receives only `{sessionID}`. The hook read the copied context before the HTTP fork returned. See `mapping-*.json` and the `fork.enter` and `fork.read` records in `plugin.jsonl`.
- The ID is `msg_` plus the fork event ID without its `evt_` prefix, then `_${seq}`. The suffix matches the source and destination SQLite `seq`, not the zero- or one-based list index. See `mapping-*.json`.
- The probe saw copies of user, settled assistant, idle, delivered synthetic, and completed compaction rows. The settled tool call ID is unchanged. The projector copies the rows within the boundary except assistants without `time.completed`, running shells, and running compactions. The assistant exclusion is live evidence. The two other exclusions are from `packages/core/src/session/projector.ts:199-214` in the v2.4.3 source.
- The new notice `msg_fork_notice_<sessionID>` is queued when the fork returns. It is absent from both the stored list and the fork hook's context. The first wake delivers it as a `synthetic` row. The nested fork copies that delivered notice with an ordinary forked ID and queues its own notice. See `fork-full.json`, `full-awake.json`, `fork-nested.json`, and `mapping-nested.json`.

## Revert and event delivery

`packages/protocol/src/groups/session.ts:545-575` defines the routes. For each route, `:id` is the session ID.

| Action | Request |
| --- | --- |
| Stage | `POST /api/session/:id/revert/stage` with `{messageID, files: false}` |
| Clear | `DELETE /api/session/:id/revert` |
| Commit | `POST /api/session/:id/revert/commit` |

- Stage left the rows intact. Clear removed the staged marker without deleting rows. The wake from clear added an `idle` row. Commit then deleted the boundary user row, two assistant rows, and the two later idle rows. The first user, assistant, and idle rows kept their IDs. See `source-settled.json`, `revert-{staged,cleared,committed}.json`, and `result.json`.
- One commit emitted one `session.revert.committed` event ID. Its data was `{sessionID, to}` with `to` equal to the deleted boundary message ID. The typed subscription delivered that event once to the owning plugin instance and once to the instance in the other location. See `result.json` and `plugin.jsonl`.
- Both location instances saw execution events from both locations after activation. Both also saw the staging event even though it carried the source location. The commit event did not carry a `location` field. The context and fork hooks ran in the owning location only. See `plugin.jsonl` and `result.json`.
- `ctx.session.context` called after commit delivery returned the three surviving stored rows. After the next prompt, the `context` hook's model input contained the surviving user and assistant plus the new user message. `ctx.session.context` still included the surviving idle row, which the model input omitted. See `revert-committed.json`, `revert-resumed.json`, and the `revert.read` and `context` records in `plugin.jsonl`.

## Implications for the plan

- **§6.2, anchors.** The latest unit before the cut survived. The latest unit after the cut did not. The probe applied the keep rule to both candidate anchors. Use stored, id-bearing OM units, not the last raw row, which can be an idle marker. Do not treat absence from `ctx.session.context` as deletion. A separate manual compaction left eight stored rows but only two visible in the plugin's context. The earlier assistant anchor still existed in storage. See `result.json`, `before-compaction.json`, and `after-compaction.json`.
- **§6.2, writer ownership.** A location-local instance does not imply a location-local Promise event subscription. Check the session's location via `ctx.session.get({sessionID})` against `ctx.location` before changing shared OM state. Do not rely on `event.location`. Apply the owning location's event through the same per-session serialization as its hooks.
- **§6.8, fork.** Positional mapping is exact over the stored, eligible prefix in these fixtures. The compacted fork copies pre-checkpoint rows, but *both* plugin context reads are windowed. Full parity after compaction needs an authoritative mapping for older rows. Do not infer an old anchor was outside the fork boundary just because it is absent from the current window. Exclude fork notices from OM units by stored type and notice identity, not by the ID prefix alone. An inherited notice loses that prefix.
- **§6.8, revert.** A commit is the invalidation signal, not stage or clear. Process the commit once in the owner. The probe saw the commit handler's context read before the next model hook. It did not establish a general scheduling barrier between the asynchronous subscriber and the hook.

The stored mapping and owning-instance delivery pass. A server-wide exactly-once assumption fails with two loaded locations.
