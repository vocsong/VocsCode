# Native steer delivery

**Property:** Every input accepted while the Native session is busy is delivered to the model exactly once. Steer and Queue each preserve their own acceptance order. When selecting pending input for dispatch, Steer takes priority over Queue. An idle, quiescent session reports `queued: 0`.

The only correction to the original property is steer priority with per-mode FIFO: Native injects steers at step boundaries, ahead of queued input that waits for turn end. An interrupt during follow-up setup leaves that turn's input in history for the next request; it is neither dropped nor retried as its own turn.

**Tool:** fast-check model-based property test in `tests/formal-native-steer-delivery.test.ts`.

**Covers:** Real `NativeAdapter.send`, `interrupt`, turn completion, and follow-up dispatch against scripted provider steps and context. Gates pause credential lookup, instruction loading, model steps, and in-turn persistence; the generator can interrupt at each gate in any turn. An independent admission ledger checks first appearances at model dispatch (replayed history is not another delivery), order, interruption, and quiescence. If setup was interrupted and no pending turn remains to carry the retained history, the test checks it on the next direct send after asserting quiescence. Deterministic tests check exact rewind history, interrupted follow-up retention without retry, persistent setup failure, and disposal with pending inputs. This does not cover real provider/network failures, real tool execution, restart, or compaction.

**Paths:** `src/main/harness/native/index.ts`, `tests/formal-native-steer-delivery.test.ts`.

**Bounds:** 96 generated cases per ending (normal completion and interrupt), up to 12 generated commands, plus fixed examples. At most 78 pause releases to settle each case without another send, then up to 78 for the direct-send probe when needed. CI seed `20261201`; local runs use fast-check's default random seed. This is bounded generated testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-native-steer-delivery.test.ts`. The file also runs in affected PR checks and the full offline suite.

**Broken-variant proof (2026-12-01, review round 1):** On unfixed `4649a117`, the corrected property exited 1 and shrank to `advance → steer` (completion) and `steer` (while waiting for the interrupted model step). Both ended idle with an undelivered steer and `queued: 1` (`native-steer-delivery-finding-3.log`). The corrected property passed on `4a2b4bf3` (`native-steer-delivery-R1-formal.log`). The pinned `regression-replay.mjs` run on those same SHAs confirmed the deterministic last-step regression red → green (`native-steer-delivery-R1-replay.log`). The setup-interrupt regression also replayed red on pre-review `8eccea6c` and green on `4a2b4bf3` (`native-steer-delivery-R1-interrupt-replay.log`).

**Broken-variant proof (2026-12-02, review round 2):** On `4fd8b465`, the deterministic regression observed `['initial', 'next']` instead of `['initial', 'q', 'next']`, and rewind returned `false`. The corrected property also failed: after an initial abort, `steer → continue → interrupt` dropped the steer from the next request (`native-steer-delivery-finding-4.log`, seed `20261201`). Both passed on `967d513b` (`native-steer-delivery-R2-formal.log`); the pinned deterministic replay confirmed red → green (`native-steer-delivery-R2-replay.log`).

**Synced at:** `23ecfa09833d014c435ee884542485b9850c9b64` (production revision tested).
