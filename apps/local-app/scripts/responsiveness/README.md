# Board and terminal measurements

Run from the repository root on Linux with workspace dependencies, Playwright Chromium, Git and tmux installed. Use the same host, browser version, viewport, build commands and fixture files on both revisions. Keep other work off the machine during timing. Each scenario needs three passing trials per revision. Compare the median of the three run-level P95s. For a sorted sample of length N, use the value at rank `ceil(0.95 * N)` starting at 1. Keep only counts, sizes and durations in shared results.

## Commands

```bash
node --test apps/local-app/scripts/transcript-load.test.js
pnpm --filter @devchain/shared build && pnpm --filter local-app build
(
  set -e
  cd apps/local-app
  node scripts/responsiveness/browser.mjs
  node scripts/responsiveness/browser.mjs --strict
  LOG_LEVEL=silent node scripts/responsiveness/transport.mjs
  LOG_LEVEL=silent node scripts/responsiveness/watcher.mjs
)
pnpm --filter local-app test:external --runTestsByPath src/common/test/responsiveness.external.spec.ts
```

The standalone validator tests use Node's TypeScript support to import the source decoder. The load tool uses the compiled decoder. To run both full profiles, keep the build unchanged throughout and use a fresh report directory. Raw reports include local provenance. The following subshell prints aggregate measures and removes the scratch files on exit.

```bash
(
  set -e
  reports=$(mktemp -d)
  trap 'rm -r "$reports"' EXIT
  for i in 1 2 3; do
    node apps/local-app/scripts/transcript-load.js --report "$reports/default-$i.json" >/dev/null
    node apps/local-app/scripts/transcript-load.js --profile many-unviewed --report "$reports/many-$i.json" >/dev/null
  done
  node - "$reports" <<'JS'
const fs = require('node:fs');
for (const profile of ['default', 'many']) {
  const values = [1, 2, 3].map(i => {
    const report = JSON.parse(fs.readFileSync(process.argv[2] + '/' + profile + '-' + i + '.json'));
    if (!report.pass) throw Error('Load checks failed');
    return report.summary.requests.canonical.p95Ms;
  });
  console.log(profile, values, values.toSorted((a, b) => a - b)[1]);
}
JS
)
```

## What each run measures

- `browser.mjs` serves the production UI on loopback. Pass one of `board`, `filtered`, `boundary`, `chat` or `floating` to repeat just that scenario. `--strict` starts Vite in development for a single diagnostic pass through Board and Chat. It injects an EpicCard render counter only in the dev server. Use its counts for diagnostics and production for timing.
- `browser-fixture.mjs` models persisted Main roots with stable UUIDs and versions in the intercepted API. The 200-root set includes 3 Draft, 80 Backlog and 117 Done. The filter mounts Draft only. The boundary loads 1,000 roots with the same filter. All views have 16 sessions. HTTP responses wait 40 ms. Board times synchronous input capture through bubble for 20 edits per field after five warmups. The opening click, CDP style and layout measurements overlap.
- The terminal uses the real xterm DOM with a fixed 40 ms simulated echo. Measure the first key separately, then 40 keys at 65 ms intervals in Chat or 100 ms over the Board. Send ten rounds of updates 150 ms apart to all 16 Chat sessions or one Board root. Chat counts include initial loads. Freshness counts the latest summary versions served. The frame sample is the animation frame following DOM insertion.
- `replay.json` contains ordered pairs of relative milliseconds and projected JSON bytes. `transport.mjs` feeds the built catalog broadcaster synthetic deltas sized to those pairs, then compact notices at identical times. It uses a private tmux socket, raw echo process and a shared FIFO model at 20 Mbps with 20 ms propagation each way. After one cold key, 100 keys run at 100 ms intervals. It checks raw PTY order and times modeled delivery. This isolates queueing and excludes gateway, proxy and WebSocket framing costs. Keep this timing separate from browser echo.
- `watcher.mjs` appends one tool call and result to an open Codex turn at each timestamp. The control completes a separate short turn per append. The built watcher and parser operate on temporary JSONL with a preloaded cache. Bytes measure the shared event projection before web delivery. Check the final message count against a full parse, cache retention and all 65 updates.
- [Routine sync](#routine-sync) measures the two-instance backend separately from the browser and terminal profiles.

## Routine sync

Run the external test command above on the staggered revision. For the synchronized comparison, use a separate checkout from before the scheduler change. Copy the same `src/common/test/responsiveness.external.spec.ts` and `src/common/test/responsiveness-health.fixture.ts` into that checkout under `apps/local-app`. Set `SYNC_PROFILE_BASELINE=1` only for the synchronized run. This flag checks that the old implementation actually exceeds four simultaneous reads. It changes no scheduling code.

Run the pairs sequentially on the same host. To isolate one phase, append `-t 'probe phase 33 ms'` to the external test command. Match 0, 33 and 66 ms across revisions and alternate which revision goes first. Use `-t 'fifth project|startup ownership'` for the separate contention and restart checks. Run the cold setup check separately on the staggered revision with `-t 'cold setup'`.

- Each `SYNC_PROFILE` line summarizes two Nest apps sharing one process, separate SQLite files, temporary Git repositories and loopback HTTP. Syncthing is simulated. The host runs real Git worktree listings. There is no browser or terminal workload.
- The fixture finishes folder setup before timing. Each of 16 projects starts with a root and a child older than the overlap window. Six ordinary rounds must apply the seed once and settle. After deleting each child on the VM, the fixture requests complete ID sets for the seventh pull. The root must survive. Each pair in `gapsMs` gives one project’s longest pull and ownership gaps in seed order. Gaps include the wait for the first successful result and must stay within two intervals.
- A separate worker warms the health endpoint, then issues 350 requests at 100 ms intervals. Compare the median run P95 and count responses over 50 ms. Treat the reduction as inconclusive if synchronized pulls produce few or no slow responses. The health target is P95 at most 50 ms and at least 50% fewer slow responses.
- Peak concurrency counts routine client status and replica reads. Stage times overlap. File upkeep includes its Git checks, VM worktree calls occur inside status requests and replica construction occurs inside changes requests. Never sum stage durations to estimate wall time.
- `SYNC_CONTENTION` measures the fifth project's first completed ownership check and mirrored child while three scans and a Git step-down are held. `SYNC_STARTUP` measures the separate recovery burst from the first host status request until home has adopted every VM generation.
- Run `-t 'journaled reclaim'` on the staggered revision. `SYNC_RECOVERY` reports the time from an injected settlement failure to the VM owner update with four peer reads held. The protected retry must reuse the published backup and clear the journal before the peers are released.
- `SYNC_COLD` starts 16 projects without manual file ticks. It uses one-second intervals and adds 38–41 ms to successful VM reads. At rounds 8, 16, 24 and 32 each position in the arrays identifies the same synthetic project. Setup must finish by the first sample. The receiver’s Git HEAD checks, replica pulls and ownership probes must advance for every project in every sample. These delayed responses are excluded from the health comparison.
- Run `-t 'queued outage'` separately on the staggered revision. Three real changes responses stay pending while the fixture directs home’s health poll to a missing loopback path for two intervals. A fourth project loses a child on the host. Its first successful pull after recovery must reconcile full IDs and remove the child from home SQLite before the next incremental request.
