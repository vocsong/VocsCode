# Control journal idempotency

**Property:** For one controller and method, a send intent identified by its admission window and idempotency key executes at most once, identical retries replay the recorded receipt while retained, and the finished receipt cannot change across transactions, restart, or pruning.

**Tool:** fast-check model-based property test in `tests/formal-control-journal-idempotency.test.ts`.

**Covers:** `ControlService.handle`/`admit`/`execute` for `sessions.send`, and real journal transactions, pruning, and load from `control.json`. The model counts execution attempts and dispatches separately and retains the first finished receipt for each window/key. It checks unchanged replay for `succeeded`, `failed`, `interrupted`, and `unknown`, including exceptions before dispatch (`failed`) and after dispatch (`unknown`). It also checks concurrent duplicate admissions, conflicting payloads, admission write failure and retry, rejected edits to finished receipts, retry grace, and refusals after pruning. An identical retained retry under write failure may replay unchanged or return `storage_unavailable`, but may not start another execution or change the receipt. The clock, resource guard and controlled session effect are test boundaries; writes and reloads use a real temporary directory. This does not cover `sessions.create`, pending-operation restart, multi-process writers, grant changes, capacity limits, or harness behavior.

**Paths:** `src/main/control/journal.ts`, `src/main/control/service.ts`, `tests/formal-control-journal-idempotency.test.ts`.

**Bounds:** 64 cases including two fixed examples: concurrent replay with write failures, reload and staggered pruning; and replay of non-success receipts after reload. Up to 24 steps, two windows, two keys, two payloads, six completion modes, and at most two concurrent calls per step. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-control-journal-idempotency.test.ts`. The file also runs in the full offline suite.

**Broken-variant proof (2026-12-01):** Temporarily removed the terminal-receipt mutation guard in `ControlJournal.transaction`. With CI seed `20261201`, the test exited 1 and shrank to `send(window 1, b, alpha) → rewrite(window 1, b)`: the rewrite committed instead of rejecting with `conflict`. Restoring the guard made the check pass.

**Broken-variant proof (2026-12-02):** In a disposable copy, excluded `failed` and `unknown` receipts from the admission lookup. With CI seed `20261201` and shrink path `1:2:0:1:2:2:5:6`, the test exited 1 and shrank seven times to two identical sends (`window 0`, key `a`, text `alpha`). The first finished as `unknown`; the retry returned a new `accepted` receipt instead of replaying the original. See `control-journal-idempotency-mutant-2.log`. The copy was removed and the unmodified production code passed the strengthened check (`control-journal-idempotency-R1-tests.log`).

**Synced at:** `c0f4fb682fd00fdce74950df7064415f8309ff2c` (production base unchanged; strengthened check passed with `CI=1` on 2026-12-02).
