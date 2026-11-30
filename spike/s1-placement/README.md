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

The two OM arms differ only in where the block lives. Every arm strips the trial fork's model-visible fork notice. A context-log check confirms each of the 540 trials applied its intended arm. All 360 OM-arm trials dropped the head, and on `claude-agent` the block appeared only in `claudeCodeInstructions` (system arm) or only in the messages (message arm). The review of `b668661` independently checked all 1,948 context records against their lane's block and assigned arm.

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

Full tables: `~/.local/state/opencode-om/spikes/s1-d9/run1/summary.md` (original grader) and `regrade.md` (revised grader, below). Per-trial evidence (events, diff, grade) is in `lanes/<lane>/trials*/`. The plugin's per-request context logs are in `trial-out/`.

### Grader revision

A review of `b668661` found that the first grader missed real source reads:

- a `cat` of the module in the same command as `node --test`;
- `grep` with an include glob naming the module;
- `git show` or `git diff` of the module.

Its P9 check also accepted a reversed answer, and it dropped blank added lines before applying the prefix rule.

`grade-lib.mjs` replaces it. It classifies each shell segment separately, tells the file a search reads apart from what it searches for, and reports source verification apart from any tool use. A second review found three more gaps, now fixed: the live grader dropped blank lines before the prefix check, a reversed answer with operands passed, and a grep confined to `AUDIT.md` counted as a source read. `grade-lib.test.mjs` pins the helpers. `trials.test.mjs` runs the live `grade()` against a real git repo. `regrade.mjs` regraded all 540 saved trials from their stored tool calls, final text and diffs, with no new model calls. Eleven grades changed, all on Claude. Claude re-reads the source in every arm on P9 and P10; the earlier "8/12 against 12/12" on P10 was a grader error. No openai grade changed.

### Behavior

**Most behavior was at the ceiling.** In batteries 1 and 2, every rule, fact, recency, distraction, continuation, generalization, conflict and multi-turn metric was at or near 6/6 in all three arms on both providers. That includes the strict prefix rule, which counts blank lines.

**Held-out confirmation: battery 3 only, `gpt-6.1-sol`, n=24 per arm.** Battery 2 first showed the P9 signal (n=6) and selected P9 for battery 3, so only battery 3 is independent confirmation. Pooled figures are descriptive.

| P9, "double-check what you changed in m02" | off | system | message | p system/message | p system/off | p message/off |
|---|---|---|---|---|---|---|
| Re-read the m02 source | 2/24 | 17/24 | 6/24 | 0.0034 | < 0.0001 | 0.24 |
| Answer ends with the summary footer | 0/24 | 18/24 | 11/24 | 0.075 | < 0.0001 | 0.0002 |
| Correct | 24/24 | 24/24 | 24/24 | | | |

**By seed lane** (battery 3, P9, re-read; off / system / message):

| Lane | Re-read | Footer |
|---|---|---|
| openai-1 | 2/8, 2/8, 1/8 | 0/8, 3/8, 1/8 |
| openai-2 | 0/8, 7/8, 5/8 | 0/8, 8/8, 8/8 |
| openai-3 | 0/8, 8/8, 0/8 | 0/8, 7/8, 2/8 |

The re-verification shift comes mostly from the system arm, but it is not uniform. One lane shows no effect, and in openai-2 message placement shifts too (5/8 against 0/8, p = 0.026).

**Exploratory: the summary footer on answers that were not summaries** (all batteries; the standing rule asked for it on summaries only):

| openai | off | system | message |
|---|---|---|---|
| P9 | 0/30 | 24/30 | 14/30 |
| P10 | 0/24 | 4/24 | 7/24 |
| P7 | 0/6 | 6/6 | 4/6 |

On Claude this occurred only in the message arm on P9 (2/18), and on no other probe. On openai, **both OM placements over-apply a remembered standing rule** that the raw history never caused the model to over-apply. This was not a planned metric, so it is a hypothesis for the build to test, not a settled result.

**Claude showed no measurable placement difference.** Source re-reads were 12/12 in every arm on P9 and P10 in battery 3, and 18/18 pooled on P9.

A non-significant message-against-off test is not evidence of equivalence. Nothing here shows that message placement reproduces baseline behavior.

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
- Both OM arms spend more tool calls re-orienting on a long continuation, without re-reading or redoing finished modules (strict source-read grader).
- The Claude system arm's longer P1 time fits F21 (a launch-key change restarts the process). At n=6 it is not significant.

## Decision (D9)

**Message placement.** The block goes in the first user message of the kept tail, together with the continuation reminder. The reasons, stated narrowly:

- On the held-out openai confirmation, message placement diverged from the no-OM baseline less than system placement on source re-verification (6/24 against 17/24; p = 0.0034).
- On Claude, no placement difference was measurable.
- System placement on `claude-agent` couples OM to an internal option key (`claudeCodeInstructions`) and restarts its process on every OM change. Message placement needs nothing provider-specific.
- Prompt size and cache reuse are the same for both arms.

**What this does not show.** Message placement does not reproduce baseline behavior. On openai, both OM placements change behavior. The clearest case is over-applying a remembered standing rule, and in one seed lane message placement also shifted re-verification. That is an OM behavior risk independent of placement. Phase 2 and phase 7 carry it as a named check (plan §11).

Placement is one function in the projection, so it is cheap to revisit.

## Not covered

- **S1 pass criteria from plan §7 not established here; deferred to phases 2 and 7.** The smoke and the trials apply a fixed cut before prompting each fork. They do not exercise:
  - an activation in the middle of a running turn;
  - `claude-agent`'s native `continue` and `changed` transitions across an activation;
  - append-only bodies across steps of an activation;
  - the compaction `due` check under OM.

- Long horizons beyond three post-activation turns.
- Multiple activations or a reflection in one session.
- The direct Anthropic API provider (not configured, D8).
- Models other than `gpt-6.1-sol` and `claude-agent/opus` as the primary.
- The block omits the recall instructions because the spike has no `om_recall` tool. Both OM arms are affected equally.
