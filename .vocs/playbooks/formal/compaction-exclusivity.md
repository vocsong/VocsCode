# Compaction exclusivity

**Property:** At most one compaction runs at a time per session.

**Tool:** fast-check model-based property test in `tests/formal-compaction-window.test.ts`.

**Covers:** `SessionCompactionController.compact`, `scheduleAuto`, and the real retry logic. Scripted adapters track outstanding compactions independently of the controller's guard. The test checks both sessions after every manual, automatic, retry-timer, or settlement step. Fake timers and adapters leave out real harness behavior, runtime replacement, and restarts. Native window sync has a [separate check](compaction-window.md). The threshold and reported usage stay fixed for the whole run, so every running compaction also holds the auto-compaction latch: the in-flight guard in `maybeAutoCompact` (`session-compaction.ts` ~:191) is masked by the latch and a mutant that removes it survives. A threshold change during a manual compaction (which clears the latch, then calls `scheduleAuto`) is not modeled.

**Paths:** `src/main/session-compaction.ts`, `tests/formal-compaction-window.test.ts`.

**Bounds:** 64 cases, up to 24 steps per case. A fixed example exercises overlapping requests, two sessions, and retry after rejection. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-compaction-window.test.ts -t 'L3: compaction exclusivity'`.

**Broken-variant proof (2026-12-01):** Removing the `active.compactionInFlight` guard from `compact()` in a scratch worktree at `48ed297c` failed on `a manual → a manual`: session `a` had two outstanding compactions instead of at most one (`compaction-exclusivity-mutant.log`). The guard was restored, and the unmodified check passed (`compaction-window-R1-tests.log`).

**Synced at:** `48ed297cbcd834d9c71da56909c658ce1ca42b3d` (production revision tested; the exclusivity guard is unchanged).
