# Control journal idempotency

**Property:** For one controller and method, a send intent identified by its admission window and idempotency key executes at most once, identical retries replay the recorded receipt while retained, and the finished receipt cannot change across transactions, restart, or pruning.

**Tool:** fast-check model-based property test in `tests/formal-control-journal-idempotency.test.ts`.

**Covers:** `ControlService.handle`/`admit` for `sessions.send`, and real journal transactions, pruning, and load from `control.json`. The model counts dispatches and retains the first finished receipt for each window/key. It checks concurrent duplicate admissions, conflicting payloads, admission write failure and retry, rejected edits to finished receipts, retry grace, and refusals after pruning. The clock, resource guard and controlled session effect are test boundaries; writes and reloads use a real temporary directory. This does not cover `sessions.create`, pending-operation restart, multi-process writers, grant changes, capacity limits, or harness behavior.

**Paths:** `src/main/control/journal.ts`, `src/main/control/service.ts`, `tests/formal-control-journal-idempotency.test.ts`.

**Bounds:** 64 cases including a fixed concurrent replay, write failure, reload, and staggered prune example; up to 24 steps, two windows, two keys, two payloads and at most two concurrent calls per step. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-control-journal-idempotency.test.ts`. The file also runs in the full offline suite.

**Broken-variant proof (2026-12-01):** Temporarily removed the terminal-receipt mutation guard in `ControlJournal.transaction`. With CI seed `20261201`, the test exited 1 and shrank to `send(window 1, b, alpha) → rewrite(window 1, b)`: the rewrite committed instead of rejecting with `conflict`. Restoring the guard made the check pass.

**Synced at:** `c0f4fb682fd00fdce74950df7064415f8309ff2c` (`CI=1 npx vitest run tests/formal-control-journal-idempotency.test.ts` passed).
