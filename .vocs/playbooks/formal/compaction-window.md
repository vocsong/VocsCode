# Compaction window

**Property:** After every step, the recorded auto-compaction window equals the newest sent window that has not been rejected (including a pending request), or the initial `undefined` if no such request exists.

**Tool:** fast-check model-based property test in `tests/formal-compaction-window.test.ts`.

**Covers:** `SessionCompactionController.scheduleAuto` and the real native window sync. The scripted adapter records requests in send order and marks each outcome without reordering writes. The model checks the record after every step, including when the newest window is still pending. The deterministic regressions exercise `onUsage` to catch duplicate adapter calls while a window is pending or after an older request rejects or acknowledges late. Fake timers and adapters leave out real harness protocols, restarts, and runtime replacement. Compaction exclusivity has a [separate check](compaction-exclusivity.md). The model assumes the engine applies window writes in send order even when replies arrive out of order; for the Claude adapter that is the CLI processing `apply_flag_settings` control requests in stdin arrival order, which this repo does not test.

**Paths:** `src/main/session-compaction.ts`, `tests/formal-compaction-window.test.ts`.

**Bounds:** 64 cases, up to 24 steps per case. Fixed examples exercise out-of-order acknowledgements, older and newer rejections, and repeated window values. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-compaction-window.test.ts -t 'L3: compaction ownership and native window'`.

**Property correction:** The original property was “At most one compaction runs at a time per session, and the recorded auto-compaction window always equals the last value the engine actually accepted — never rolled back to a stale value by an overlapping or failed call.” `request 100k` failed at step 0: the record was `100000` before any acceptance, when the model expected `undefined` (`compaction-window-finding.log`). Recording a pending window is deliberate: it prevents another usage report from sending it again. The corrected property requires the newest non-rejected request while calls are pending and the newest accepted request **by send order** when all calls have settled. Reply order does not determine which write wins.

**Broken-variant proof (2026-12-01):** On unfixed `8fa57e65`, `request 100k → request 250k → reject oldest` left the record `undefined` instead of the pending `250000` (`compaction-window-finding-3.log`). A scratch mutant that always restored the accepted value on settlement failed on the same trace (`compaction-window-mutant-2.log`). Pinned replay of `request 100k → request 250k → accept newest → reject oldest` and a usage report made three adapter calls instead of two on `8fa57e65`, and passed on `48ed297c` (`compaction-window-R1-replay.log`). Swapping the final rejection for a late acknowledgement likewise failed on `06689ca8` and passed on `48ed297c` (`compaction-window-R1-late-ack-replay.log`).

**Synced at:** `48ed297cbcd834d9c71da56909c658ce1ca42b3d` (production revision tested; later changes only register and document the checks).
