# Analytics sync coalescing

**Property:** Analytics sync requests run one at a time, with all requests made during the same active sync coalescing into exactly one follow-up.

**Tool:** fast-check model-based property test in `tests/formal-analytics-sync.test.ts`.

**Covers:** Real `AnalyticsSync.sync` and `connected`, with controlled reconnect timers and manifest acknowledgments. The model counts expected upload starts and checks snapshot reads and pending manifest PUTs after each step. It covers uploads while sharing stays enabled and the relay accepts requests; it does not model clear ordering, relay failures, or process restarts.

**Paths:** `src/main/remote/analytics-sync.ts`, `tests/formal-analytics-sync.test.ts`.

**Bounds:** 64 runs of up to 24 generated steps, with a fixed overlapping example and two drain steps per case. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-analytics-sync.test.ts -t analytics-sync-coalescing`.

**Broken-variant proof (2026-12-02):** A scratch copy of `AnalyticsSync.sync()` set `again` but dropped the follow-up call. The check exited 1 and shrank to `sync → sync` (seed `20261201`, path `0:2:2:4`): after confirming the first manifest, the model expected two snapshot reads but got one. See `analytics-sync-coalescing-mutant.log`. The mutant was discarded and the check passed on unchanged production.

**Synced at:** `68244c69ee0f239fc962078a528e8a16f786b3c0` (production revision tested; single-flight and follow-up behavior are unchanged by the clear-before-upload fix).
