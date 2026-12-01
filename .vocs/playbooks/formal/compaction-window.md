# Compaction window

**Property:** At most one compaction runs at a time per session. Whenever no `setAutoCompactionWindow` call is in flight, the recorded auto-compaction window equals the value the engine last accepted (or `undefined` if it has accepted none since the runtime started). An overlapping or failed call never rolls the record back past a newer accepted value.

**Tool:** fast-check model-based property tests in `tests/formal-compaction-window.test.ts`.

**Covers:** `SessionCompactionController.compact`, `scheduleAuto`, and the real retry and native window sync logic. The model counts unsettled compactions for two sessions at every step and compares the recorded window with the scripted engine's last acceptance at every settled step. It allows an optimistic record while a window call is pending. The deterministic regression also exercises `onUsage` and checks that usage neither duplicates the pending request nor resends the accepted window after an older rejection. Fake timers and adapters leave out real harness protocols, process restarts, and runtime replacement.

**Paths:** `src/main/session-compaction.ts`, `tests/formal-compaction-window.test.ts`.

**Bounds:** 64 cases per property, up to 24 steps per case. Fixed examples exercise contention, retry, opposite settlement orders, both requests failing, and repeated window values. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-compaction-window.test.ts`.

**Broken-variant proof (2026-12-01):** With the corrected model and pre-fix production code, `request 100k → request 250k → accept newest → reject oldest` failed at the final step: the record was `undefined` while the engine held `250000` (`compaction-window-finding-2.log`). The same trace caused a third adapter call on the next usage report. Both properties and the deterministic regression passed on the fix (`compaction-window-pass.log`); pinned regression replay is saved as `compaction-window-replay.log`.

**Synced at:** `4649a117cb67d2647544819ce89a2b0c7943601e` (the fix's develop-side parent; test-only commits intervene before the production fix).
