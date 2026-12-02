# Analytics sync

**Property:** Analytics syncs run one at a time, overlapping requests coalesce into exactly one follow-up, and an owed clear must be confirmed before a later upload starts.

**Tool:** fast-check model-based property tests in `tests/formal-analytics-sync.test.ts`, plus a deterministic regression example.

**Covers:** Real `AnalyticsSync.sync`, `connected`, and `sharingChanged`, with controlled relay replies and timers. The models track expected upload starts and unconfirmed deletion requests independently of production state. The single-flight check overlaps calls and reconnect timers with an unconfirmed manifest; the deletion check varies sharing and relay health between syncs. It does not cover process restarts, sharing changes during an in-flight upload, or actual relay storage.

**Paths:** `src/main/remote/analytics-sync.ts`, `tests/formal-analytics-sync.test.ts`.

**Bounds:** 64 runs per property, up to 24 generated steps each, plus a fixed example per property and two drain steps for single-flight. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-analytics-sync.test.ts`.

**Broken-variant proof (2026-12-01–2026-12-02):** Pre-fix production failed the clear-ordering property with `relay refuses clear → disable sharing → enable sharing` (seed `20261201`, path `7:6:8:9`): it sent `PUT /v1/analytics/part?id=tools` without a confirmed DELETE. The unchanged properties and the deterministic regression passed on the production fix on 2026-12-02. The deterministic assertion also replayed red on base `b93071b87e4bc1a3322c9471fb9620bc73a5265e` and green on the fix.

**Synced at:** `601985aac60df4926f916d45b28f7c0dfce26b8d` (production revision tested; uploads wait for confirmation of any owed clear).
