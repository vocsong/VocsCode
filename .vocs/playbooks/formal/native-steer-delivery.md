# Native steer delivery

**Property:** Every input accepted while the Native session is busy is delivered to the model exactly once, except that interrupting a follow-up before its first dispatch consumes the input that started its setup without dispatching it. Steer and Queue each preserve their own acceptance order. A queued input cannot be delivered while any steer accepted before that delivery is still pending. An idle, quiescent session reports `queued: 0`.

The original global FIFO property was incorrect: Native injects steers at step boundaries, ahead of queued input that waits for turn end. The corrected property still detects stranding through both exactly-once delivery and the idle count.

**Tool:** fast-check model-based property test in `tests/formal-native-steer-delivery.test.ts`.

**Covers:** Real `NativeAdapter.send`, `interrupt`, turn completion, and follow-up dispatch against scripted provider steps and context. Gates pause credential lookup, instruction loading, model steps, and in-turn persistence; the generator can interrupt at each gate in any turn. An independent admission ledger checks first appearances at model dispatch (replayed history is not another delivery), order, interruption, and quiescence. Deterministic tests check exact rewind history, interrupt during follow-up setup, persistent setup failure, and disposal with pending inputs. This does not cover real provider/network failures, real tool execution, restart, or compaction.

**Paths:** `src/main/harness/native/index.ts`, `tests/formal-native-steer-delivery.test.ts`.

**Bounds:** 96 generated cases per ending (normal completion and interrupt), up to 12 generated commands, plus fixed examples. At most 78 pause releases to settle each case without another send. CI seed `20261201`; local runs use fast-check's default random seed. This is bounded generated testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-native-steer-delivery.test.ts`. The file also runs in affected PR checks and the full offline suite.

**Broken-variant proof (2026-12-01, review round 1):** On unfixed `4649a117`, the corrected property exited 1 and shrank to `advance → steer` (completion) and `steer` (while waiting for the interrupted model step). Both ended idle with an undelivered steer and `queued: 1` (`native-steer-delivery-finding-3.log`). The corrected property passed on `4a2b4bf3` (`native-steer-delivery-R1-formal.log`). The pinned `regression-replay.mjs` run on those same SHAs confirmed the deterministic last-step regression red → green (`native-steer-delivery-R1-replay.log`). The setup-interrupt regression also replayed red on pre-review `8eccea6c` and green on `4a2b4bf3` (`native-steer-delivery-R1-interrupt-replay.log`).

**Synced at:** `4a2b4bf3be25888e8af873fb683a7af05a8ba118` (production revision tested).
