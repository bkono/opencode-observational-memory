# S3. Storage latency, size, and restart

## Question

Can OM keep 20 to 200 KiB per-session records in `ctx.storage` with p95 writes below 10 ms? How does a prefix scan paginate, and do values survive a server restart?

## Method

Run `node spike/s3-storage/run.mjs` from the repo root with OpenCode v2.4.3 on `PATH`. The runner uses port 47331, a fresh XDG tree, one scratch SQLite file, and no model calls. It opens the plugin inventory to activate the plugin. OpenCode loads location plugins asynchronously, so the runner waits for the plugin's setup evidence.

The plugin interleaves four sizes for 32 measured rounds after two warm-up rounds. Each round inserts a new key, reads and compares the full value, then removes the key. The timings include the awaited promise API and SQLite, but exclude value construction, comparison, and removal. Sizes are exact UTF-8 JSON bytes, including the string quotes. The scan loads 1,024 zero-padded keys with 20 KiB values and checks every key and value. The restart phase starts a new process against the same database and reads without reseeding.

## Results

Evidence directory: `~/.local/state/opencode-om/spikes/s3/run-27RKs3/`.

| JSON value | Set p50 / p95 (ms) | Get p50 / p95 (ms) |
| --- | ---: | ---: |
| 1 KiB | 0.038 / 0.069 | 0.024 / 0.110 |
| 20 KiB | 0.075 / 0.171 | 0.032 / 0.088 |
| 200 KiB | 0.333 / 0.498 | 0.087 / 0.134 |
| 2 MiB | 4.757 / 8.180 | 0.640 / 1.112 |

- `seed.json` records no measured round-trip failures. It contains all samples and their ranges. One 2 MiB write took 11.65 ms despite passing at p95.
- `seed.json` records 11 default pages of `100 × 10 + 24` in 15.58 ms and two pages of `1,000 + 24` in 11.11 ms at `limit: 1000`. `limit: 5000` produced the same two page sizes. Each scan configuration ran in sequence, so the scan timings do not establish a speedup.
- `seed.json` confirms ascending keys and an exclusive `after` bound, even if that key does not exist. A page with more matches returns its last key as `next`. An exact final page and a scan past the last key omit `next`. `limit: 0` clamps to one.
- `seed.json` records successful round trips at 4, 8, 16, 32, and 64 MiB. The 64 MiB write took 175.10 ms. That was the probe ceiling, not the API's maximum.
- `reopen.json` shows that a new server PID read the prior PID's marker, the 200 KiB value, and a 20 KiB scan entry. A removed key stayed missing. This tests an orderly restart, not a crash or power loss.
- `~/.local/state/opencode-om/spikes/s3/run-wR04EH/results.json` reproduces the pass, pagination counts, 64 MiB round trip, and restart checks. The two runs put set p95 at 0.101 to 0.171 ms at 20 KiB, 0.437 to 0.498 ms at 200 KiB, and 5.986 to 8.180 ms at 2 MiB.

## Answer

Pass. Use `ctx.storage` for 20 to 200 KiB OM chunks. The local p95 write budget had at least 20× headroom at those sizes. Use direct lookups on the per-step path and page scans for bulk work. These serial tests use text-heavy JSON strings and do not establish tail latency under concurrent tenant load.
