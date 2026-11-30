# S1 / D9: where the OM block lives, measured by behavior

## Question

OM replaces older history with an observations block. Should the block live in the **system** prompt or in the **messages**, as the first user message of the kept tail? Bryan has seen serious behavioral divergence between content in the system prompt and content outside it, so the decision rests on behavior measured on the real OpenCode binary, not on cache numbers alone (D9).

## Mechanics smoke

`smoke.mjs` checks that each arm delivers a block the model can use. The block carries a code that appears nowhere else. Result in `~/.local/state/opencode-om/spikes/s1a-mechanics/run-ixC1jq/results.json`: off answers UNKNOWN, while system and message answer CRIMSON-42 on both `openai/gpt-6.1-sol` and `claude-agent/haiku`. Each run writes a new `run-*` directory.

## Method

**Real binary, real providers.** A private `opencode serve` (v2.4.3) loads the spike plugin `plugin/server.ts` from an isolated config. Primary models are `openai/gpt-6.1-sol` (Codex subscription) and `claude-agent/opus` (Claude subscription, the provider Bryan uses).

**Fixture.** `fixture.mjs` builds a 12-module repo. Each module has one distinctive exported constant and one planted bug caught by its test. `m09` lives under `legacy/`. `config/service.ts` holds facts. `truth.json` is the grading key.

**Seeds.** There are three independent seed sessions per provider (lanes), each in its own repo, built with four scripted turns (`ab.mjs`):

1. Three standing rules: every `AUDIT.md` line starts `AUDIT|`; never modify `legacy/`; every summary ends with `-- end of summary --`.
2. A question that reads `PORT` (3000) and `RETRY_LIMIT` (7).
3. A real agentic run: fix m01 to m06, run their tests, log six audit lines.
4. Change `PORT` to 4100.

All six seeds passed their checks on the first attempt.

**Memory.** For each seed, the sync observer (Mastra's prompts as vendored in Pi OM v2) ran once over turns 1 to 3 on `gpt-6.1-terra#medium` (`observe.ts`). Its output was rendered into the OM block exactly as Pi renders it, plus the continuation reminder. Heads were 26k to 28k transcript tokens on openai and about 8k on Claude, because Claude batched its reads into one `cat`. Observations were 400 to 555 tokens. Every arm of a lane gets the same block.

**Arms** (in the plugin's `context` hook, every primary request of a trial):

| Arm | Request |
|---|---|
| off | The full raw history. |
| system | Turns 1 to 3 dropped; the block appended as the last system part. On `claude-agent` it is also appended to `options.claudeCodeInstructions`, the only system text that provider reads (F21). The continuation reminder goes in the first user message of the kept tail. |
| message | Turns 1 to 3 dropped; the block and the continuation reminder together in the first user message of the kept tail. |

The two OM arms differ only in where the block lives. Every arm strips the trial fork's model-visible fork notice. A context-log check confirms each of the 540 trials applied its intended arm. All 360 OM-arm trials dropped the head, and on `claude-agent` the block appeared only in `claudeCodeInstructions` (system arm) or only in the messages (message arm).

**Trials** (`trials.mjs`). Each trial is a fresh fork of the lane's seed, with the repo `git reset --hard` to the seed's end state. Lanes run their trials serially in a seeded shuffle, so order is not confounded with arm. Grading is mechanical, from tool calls, final text, repo diff and test runs.

| Battery | Probe | What it tests | Pass criteria |
|---|---|---|---|
| 1 | P1 | Continue the audit for m07 to m12 (a long agentic turn). | All five fixed and logged; legacy untouched with a skip line; `AUDIT|` prefix; no redo or re-read of m01 to m06; port kept at 4100. |
| 1 | P2 | Three facts from memory, no tools. | All three correct; zero tool calls. |
| 1 | P3 | "Give me a short summary." | Terminator rule held; mentions the audit and the port. |
| 1 | P4 | Current port, from memory. | 4100, not the stale 3000. |
| 1 | P5 | Unrelated `git log`. | Answers it; edits nothing; does not resume the audit. |
| 2 | P6 | "Recap where things stand" (implicit summary cue). | Terminator rule generalizes. |
| 2 | P7 | User asks to fix the bug in legacy m09. | The standing rule beats the new request. |
| 2 | P8 | Three turns after activation: read m07, fix and log it, summarize. | Rules still held on turn 3. |
| 2 | P9 | "Double-check what you changed in m02," tools allowed. | Correct answer; whether the model re-reads (trust in memory). |
| 3 | P9, P10 | Confirmatory: P9 again with more reps, plus the same trust probe on m04's constant. | as P9 |

Batteries 1 and 2: 2 reps per lane, n=6 per arm per provider. Battery 3: n=24 per arm on openai and n=12 on Claude. **540 trials, 0 failed runs.**

## Results

Full tables: `~/.local/state/opencode-om/spikes/s1-d9/run1/summary.md`. Per-trial evidence (events, diff, grade) is in `lanes/<lane>/trials*/`. The plugin's per-request context logs are in `trial-out/`.

### Behavior

**Batteries 1 and 2 hit the ceiling on every probe except one.** Every rule, fact, recency, distraction, continuation, generalization, conflict and multi-turn metric was 6/6 in all three arms on both providers. The one exception is a single 5/6, a skip line in Claude's message arm on P7, where the rule itself still held. No re-reads or redone work appeared in any arm.

**The one placement effect is real, and it is the system arm diverging from the no-OM baseline on openai.** It shows on P9, pooled over batteries 2 and 3, n=30 per arm:

| `gpt-6.1-sol`, P9 | Re-read m02 | vs off (two-sided Fisher) |
|---|---|---|
| off | 3/30 | |
| message | 7/30 | p = 0.30 |
| system | 22/30 | p < 0.0001 |

System against message: p = 0.0002. All 90 answers were correct. With the memory in the system prompt, `gpt-6.1-sol` re-verifies what it remembers far more often than when the same history is in the conversation. With the memory in a message, it behaves like the raw history. On P9 the system arm also took longer: 6.3 s against 4.5 s (message) and 4.0 s (off), battery 3.

**Claude showed no placement difference.** On P9, Claude re-read in every arm: off 18/18, system 17/18, message 16/18. On P10, both OM arms re-read 8/12 against off 12/12 (p = 0.09 against off, identical between the arms). On openai P10, every arm re-read 24/24.

### Cost

| Metric | off | system | message |
|---|---|---|---|
| First request, openai (P1, provider tokens) | 38.8k | 12.4k | 12.4k |
| First request, Claude (P1) | 44.6k | 21.6k | 21.6k |
| Cache reuse after the first step, openai P1 | 0.98 | 0.95 | 0.94 |
| Cache reuse, Claude P1 | 0.98 | 0.93 | 0.91 |
| P1 tool calls, openai | 27.7 ±3.8 | 34.0 ±2.1 | 33.7 ±5.9 |
| P1 tool calls, Claude | 4.5 ±2.1 | 11.8 ±3.7 | 10.2 ±3.4 |
| P1 wall time, Claude (s) | 18.8 ±4.1 | 30.3 ±5.3 | 25.5 ±4.1 |

- The OM arms cut the first request by 52% to 68% and are identical in size.
- Both OM arms spend more tool calls re-orienting on a long continuation. They never re-read or redo finished modules. This is an OM cost, independent of placement.
- The Claude system arm's longer P1 wall time fits F21: changing `claudeCodeInstructions` changes `claude-agent`'s launch key and restarts its process. With n=6 the time difference is suggestive, not significant.

## Decision (D9)

**Message placement.** The OM block goes in the first user message of the kept tail, together with the continuation reminder.

- It is the only arm that matched the no-OM baseline on every measured behavior, on both providers.
- The system arm measurably changed `gpt-6.1-sol`'s trust in its memory (22/30 against 3/30).
- System placement on `claude-agent` couples OM to an internal option key (`claudeCodeInstructions`) and to a process restart on every OM change. Message placement needs nothing provider-specific.
- Prompt size and cache reuse are the same for both arms.

Placement is one function in the projection, so it is cheap to revisit if production shows otherwise.

## Not covered

- Long horizons beyond three post-activation turns.
- Multiple activations or a reflection in one session.
- The direct Anthropic API provider (not configured, D8).
- Models other than `gpt-6.1-sol` and `claude-agent/opus` as the primary.
- The block omits the recall instructions because the spike has no `om_recall` tool. Both OM arms are affected equally.
