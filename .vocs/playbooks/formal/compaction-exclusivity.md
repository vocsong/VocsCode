# Compaction exclusivity

**Property:** At most one compaction runs at a time per session.

**Tool:** fast-check model-based property test in `tests/formal-compaction-window.test.ts`.

**Covers:** `SessionCompactionController.compact`, `scheduleAuto`, and the real retry logic. Scripted adapters track outstanding compactions independently of the controller's guard. The test checks both sessions after every manual, automatic, retry-timer, or settlement step. Fake timers and adapters leave out real harness behavior, runtime replacement, and restarts. Native window sync has a [separate check](compaction-window.md).

**Paths:** `src/main/session-compaction.ts`, `tests/formal-compaction-window.test.ts`.

**Bounds:** 64 cases, up to 24 steps per case. A fixed example exercises overlapping requests, two sessions, and retry after rejection. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-compaction-window.test.ts -t 'L3: compaction exclusivity'`.

**Broken-variant proof (2026-12-01):** Removing the `active.compactionInFlight` guard from `compact()` in a scratch worktree at `48ed297c` failed on `a manual → a manual`: session `a` had two outstanding compactions instead of at most one (`compaction-exclusivity-mutant.log`). The guard was restored, and the unmodified check passed (`compaction-window-R1-tests.log`).

**Synced at:** `48ed297cbcd834d9c71da56909c658ce1ca42b3d` (production revision tested; the exclusivity guard is unchanged).
