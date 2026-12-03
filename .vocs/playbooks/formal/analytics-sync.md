# Analytics sync: clear before upload

**Property:** The relay must confirm an owed clear before any upload is sent by a subsequent sync.

**Tool:** fast-check model-based property test and deterministic examples in `tests/formal-analytics-sync.test.ts`.

**Covers:** Real `AnalyticsSync.sync` and `sharingChanged`, with controlled relay replies. The model tracks unconfirmed deletion requests independently of production and checks outgoing PUTs, including when only the DELETE has no connection. A fixed test disables sharing with a manifest PUT pending and checks the follow-up after a successful manifest reply. This is a guarantee about subsequent syncs, not about retries within an already active upload: a manifest 409 can still cause a resend before the queued DELETE (reproduced in `analytics-sync-R1-in-flight-409.log`). Process restarts and actual relay storage are not covered.

**Paths:** `src/main/remote/analytics-sync.ts`, `tests/formal-analytics-sync.test.ts`.

**Bounds:** 64 runs of up to 24 generated steps, with two fixed sequences and two standalone deterministic examples. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-analytics-sync.test.ts -t 'analytics-sync clear-before-upload'`.

**Broken-variant proof (2026-12-01–2026-12-02):** Pre-fix production sent `PUT /v1/analytics/part?id=tools` after `relay refuses clear → disable sharing → enable sharing` without a confirmed DELETE (seed `20261201`, path `7:6:8:9`, `analytics-sync-finding.log`). The check passed with production fix `68244c69ee0f239fc962078a528e8a16f786b3c0`. Removing the check for a skipped clear also fails: `relay misses DELETE → disable sharing → enable sharing` sends the same premature PUT (seed `20261201`, path `1:11`, `analytics-sync-R1-skipped-clear-mutant.log`). The mutant was discarded and the check passed on unchanged production.

**Synced at:** `b3b290d92e91a042ee6dcbbabbb5411f0ee1dcbd` (production revision tested; subsequent uploads wait for confirmation of any owed clear).
