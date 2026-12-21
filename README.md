# opencode-observational-memory

Observational Memory (OM) keeps the model's context small in long OpenCode sessions. It replaces older conversation in the model's context with dated observations and leaves the original messages in OpenCode for recall.

## Install OM

Use OpenCode v2.4.3 or later. OpenCode bundles Bun and loads the plugin's TypeScript source directly. Use Node.js 24 or later and pnpm to install dependencies.

1. Clone the repository and install its production dependencies:

   ```sh
   git clone https://github.com/bkono/opencode-observational-memory.git
   cd opencode-observational-memory
   pnpm install --prod --frozen-lockfile
   ```

2. Add OM to `plugins` in `opencode.json`. See [OpenCode config locations](https://opencode.ai/docs/config#locations) to choose a global or project config. Use the absolute path to your clone and keep any existing entries. OM installs separately from `sbd-install`.
3. Set `compaction.background` to `false`. Otherwise, OpenCode can reuse an earlier checkpoint preparation without observing messages that arrived afterward.
4. For recall before the last compaction, set `experimental.sqlite_fts` to `true`. It lets `om_recall` direct the model to OpenCode's `opencode.session.read` tool for that older history.

```json
{
	"$schema": "https://opencode.ai/config.json",
	"plugins": [{ "package": "/absolute/path/to/opencode-observational-memory" }],
	"compaction": { "background": false },
	"experimental": { "sqlite_fts": true }
}
```

## Configure the memory models and time zone

To prefer a model for the observer and reflector, set `options.model` on the OM entry in `plugins`. Use a model reference in `provider/model` or `provider/model#variant` form, or a list of references in preference order. OM tries available overrides before the default chain:

1. `openai/gpt-6.1-terra#medium`
2. `openai/gpt-6-luna#medium`
3. `openai/gpt-5.6-luna`
4. `claude-agent/haiku`

OM skips models and variants that OpenCode does not list as available. If none are available, OM pauses new work and keeps using any existing memory.

To override the server's local time zone for OM dates and timestamps, set `options.timeZone` to an IANA time zone such as `Etc/UTC`. For example, the OM plugin entry can be:

```json
{
	"package": "/absolute/path/to/opencode-observational-memory",
	"options": {
		"model": "claude-agent/haiku",
		"timeZone": "Etc/UTC"
	}
}
```

## Enable OM and configure agents

OM is on by default for every primary agent. Set `options.enabled` to `false` to turn it off by default, and set `options.activationByAgent.<agent>.enabled` to override the default for one agent. `OPENCODE_OM_DISABLE=1` still turns OM off completely.

```json
{
	"package": "/absolute/path/to/opencode-observational-memory",
	"options": {
		"enabled": false,
		"activationByAgent": {
			"sbd-lead": {
				"enabled": true,
				"pendingTokens": 100000,
				"atWakeOnly": true,
				"midTurnTokens": 175000
			},
			"sbd-orchestrator": { "enabled": true, "pendingTokens": 100000, "atWakeOnly": true }
		}
	}
}
```

The agent comes from each request, so switching agents mid-session follows the new agent. When OM is off for an agent, a session without published memory sends its messages unchanged and does not offer `om_recall`. A session with published memory keeps showing its observations in place of the covered messages and keeps `om_recall`, but it starts no new observing or reflection and writes no new memory. Compaction is left to OpenCode. Turning the agent back on catches up on what arrived while it was off. If OpenCode compacted the session while OM was off, OM catches up from that compaction summary and the messages still visible, because the earlier raw messages are no longer in context.

Each entry in `activationByAgent` can also change when that primary agent replaces raw history with ready observations. `pendingTokens` defaults to 30,000 and accepts integers at or above that value. `atWakeOnly` defaults to `false`. When enabled, a user prompt or background result can activate ready observations on the first model request of a new OpenCode execution. Results delivered to an execution already in progress do not trigger a new wake. OM can still publish near the model's input limit, and host compaction remains available. `midTurnTokens` is optional. When estimated visible input, including the system prompt and tool definitions, reaches `midTurnTokens`, OM steps in through its emergency path. It accepts an integer of at least 30,000 and not below that entry's `pendingTokens`. The lower of `midTurnTokens` and the model-window safety limit applies, and when the window is unknown `midTurnTokens` alone applies; omitting it leaves today's behavior. After OM steps in, active memory, the system prompt and tools, pinned or unread input, and a short raw tail remain in view. A `midTurnTokens` value close to that remainder can make OM step in repeatedly mid-turn, so leave generous headroom above it. An entry that sets any of the three activation fields uses the per-agent activation path, which also changes how the 60k observation backstop and background batching behave. These fields apply only when the agent is enabled. Remove an entry to return that agent to the global default and the default 30,000-token activation behavior.

## Use OM

OM runs automatically in primary sessions. The background observer records older messages as dated observations. At 30,000 pending tokens, OM can activate ready observations in place of the covered messages. At 40,000 observation tokens, OM can apply a buffered reflection that condenses older observations. When OM can safely handle compaction, including `/compact`, it updates memory and supplies a text checkpoint instead of running a second summarizer. Reverting restores earlier memory, and a fork inherits memory at its fork point. The model can call `om_recall` with an observation's range or a search query to look up details in the raw history.

When OM activates observations, publishes a reflection, or rolls over to a new day, it can carry omitted OpenCode goal and todo state in a dated snapshot. Later goal messages and todo calls supersede that snapshot.

The same snapshot keeps the text of skills the model loaded. When OM omits a `skill` tool result, its text moves into the OM block word for word, one copy per skill, so the skill stays loaded. `options.skillTokens` bounds the kept text. It defaults to 16,000 estimated tokens, and 0 turns it off. Over the budget, the oldest loads drop first. The block names them as not kept there and tells the model to load one again before applying it, unless its full text is still visible elsewhere in the conversation. Kept skill text stays in view after OM steps in, so count it with active memory when you choose `midTurnTokens`. On a small model window, lower `skillTokens` or turn it off: with the default budget, a 64k window and a 30,000 trigger, about 15k of kept skills plus memory and a pinned request left too little room, and OM stepped in on every following request.

The OpenCode terminal UI shows a footer like `OM 12.0k/30.0k · mem 6.0k/40.0k · observing…`. The counts show pending tokens and active memory against their thresholds. Run `/om` for status, model availability, and failures. Run `/om observations` to read the active observations. OM does not change subagent sessions and does not send toasts.

## Disable or trace OM

Use `options.enabled` and `options.activationByAgent` to turn OM off for all agents or for selected agents. `OPENCODE_OM_DISABLE=1` in the OpenCode server's environment before it starts is the hard off. It wins over those options, OM registers no hooks or tools, and its status RPC stays available and reports that OM is disabled. To stop loading OM altogether, remove its entry from `plugins`.

To debug OM, set `OPENCODE_OM_TRACE=/path/to/trace.jsonl` in the server's environment. OM appends events to that file.

## Known limits in v1

- The model may re-read a source file instead of calling `om_recall`, even when OM has the relevant observations.
- Large attachments add about 2 ms per MiB to reads of message metadata in the synthetic latency test.
- On a compaction turn, OpenCode includes the newest user request as text inside the checkpoint rather than preserving it as a separate message.
- The desktop status pill is deferred. iOS has RPC access but no OM interface.
- `midTurnTokens` is a trigger for the emergency path, not a maximum, and that decision has no cooldown. With little headroom left, each new read unit can trigger another mid-turn observation and publication.
- Use one OpenCode server per data directory. Concurrent servers can conflict over OM writes or pause each other's active goals.

## Development

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
```

OpenCode loads the TypeScript source directly (`exports["./server"]`); there is no build step.

`pnpm upstream:diff` checks the vendored OM code against the pinned Mastra source.

The live runners target OpenCode v2.4.3:

- `node test/live/smoke.mjs` runs the smoke test with OpenCode's simulated provider.
- `node test/live/real/run.mjs` runs live checks with configured providers and archives its test sessions.
- Phase 7 adds `node test/eval/run.mjs --full` to run the live behavior and latency evaluations.

See the [rebuild plan](docs/plan.md) for design decisions and the [behavior lock](docs/lock.md) for the behaviors carried over from Pi OM v2, itself a port of Mastra's Observational Memory. The history before the rebuild is under the tag `legacy/v0.2.1`.
