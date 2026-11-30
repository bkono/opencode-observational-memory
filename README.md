# opencode-observational-memory

Observational Memory (OM) for OpenCode v2. OM keeps long sessions inside a small, cache-stable context. A background observer turns older conversation into dated observations, a reflector condenses them, and the raw history stays in OpenCode for recall.

**Status:** being rebuilt for OpenCode v2 (phase 0, spikes). Not ready for use.

- `docs/plan.md`: the plan, decisions and verified OpenCode facts.
- `docs/lock.md`: the numbered behavior lock (rows B1 onward) the build follows.

The behavioral reference is Pi OM v2 (`bkono/sbd-pi-extensions`, `packages/pi-om-extension`), itself a port of Mastra's Observational Memory (`@mastra/memory`). The history before this rebuild is kept under the tag `legacy/v0.2.1`.

## Development

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
```

OpenCode loads the TypeScript source directly (`exports["./server"]`); there is no build step.
