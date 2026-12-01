# Native steer delivery

**Property:** Every input accepted while the Native session is busy is delivered to the model exactly once. Steer and Queue each preserve their own acceptance order. A queued input cannot be delivered while any steer accepted before that delivery is still pending. An idle, quiescent session reports `queued: 0`.

The original global FIFO property was incorrect: Native injects steers at step boundaries, ahead of queued input that waits for turn end. The corrected property still detects stranding through both exactly-once delivery and the idle count.

**Tool:** fast-check model-based property test in `tests/formal-native-steer-delivery.test.ts`.

**Covers:** Real `NativeAdapter.send`, `interrupt`, turn completion, and follow-up dispatch against scripted provider steps and context. Gates pause credential lookup, instruction loading, model steps, and persistence. An independent admission ledger checks first appearances at model dispatch (replayed history is not another delivery), order, and quiescence. A deterministic final-step regression also checks separate completed turns and the follow-up's rewind boundary. This does not cover provider/network or setup failures, real tool execution, runtime disposal/restart, or compaction.

**Paths:** `src/main/harness/native/index.ts`, `tests/formal-native-steer-delivery.test.ts`.

**Bounds:** 96 generated cases per ending (normal completion and interrupt), up to 12 generated commands, plus fixed examples. At most 78 pause releases to settle each case without another send. CI seed `20261201`; local runs use fast-check's default random seed. This is bounded generated testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-native-steer-delivery.test.ts`. The file also runs in affected PR checks and the full offline suite.

**Broken-variant proof (2026-12-01):** On unfixed production code, the corrected property exited 1 and shrank to `continue → steer` (completion) and `steer` (while waiting for the interrupted model step). Both ended idle with an undelivered steer and `queued: 1` (`native-steer-delivery-finding-2.log`). The fix passed the corrected check (`native-steer-delivery-pass.log`); the deterministic last-step regression also went red → green in the pinned replay (`native-steer-delivery-replay.log`).

**Synced at:** `6ea64f1711364e0789b09bb6ff8f306e0ded2e37` (the `develop` parent of the fix series; the fixed variant is this series' Native adapter).
