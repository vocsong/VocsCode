# Session store persistence

**Property:** After queued work settles, the persisted index and transcripts match the expected live sessions; a failed write preserves the previous good file, and the next successful write converges to the expected state.

**Tool:** fast-check model-based property test in `tests/formal-session-store-persistence.test.ts`.

**Covers:** The real `SessionStore` with temporary directories and filesystem delay and ENOSPC injection. The model checks index order and transcript contents or absence after each step, including append/rewrite ordering, import/remove serialization, and write recovery. An index-stage delete failure leaves the original session loadable unless a same-ID import is queued to take over the ID and directory. With duplicate removes queued together, a successful second remove still deletes the session; if both writes fail, the original remains loadable. Deterministic regressions also check restart and delete retry. This does not cover cleanup-stage failures, process crashes, or multiple store instances writing concurrently.

**Paths:** `src/main/store.ts`, `tests/formal-session-store-persistence.test.ts`.

**Bounds:** 64 runs, up to 16 steps per case over two session IDs, with a fixed example exercising write failures, queued replacements, and duplicate removes with one or two failed index writes. CI seed `20261201`; local runs use fast-check's random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-session-store-persistence.test.ts`.

**Broken-variant proof:** On 2026-12-02 the pre-fix store failed the L3 check on `import(a) → ENOSPC removing(a) → persist()`: the session vanished from the index while its transcript remained (`session-store-persistence-finding.log`, seed `20261201`, shrink path `6:2:2:3:4`). Pinned replay of the deterministic example failed on `8fa57e6572d51bc9fb00235069ae417b6c46d3eb` at the visibility assertion and passed on the production fix (`session-store-persistence-replay.log`). The updated L3 check passed on the fix (`session-store-persistence-pass.log`).

Round 1 (2026-12-02): The extended model failed on the pre-fix store at `import(a) → two queued removes(a), both ENOSPC` (`session-store-persistence-R1-model-red.log`, seed `20261201`, shrink path `0:5:7`). Pinned replay failed at the visibility assertion on `1ceea83d11d0087c53126ab47106c70e8834d31e` and passed on the production fix (`session-store-persistence-R1-replay.log`). The full formal file passed on the fix (`session-store-persistence-R1-formal-session-store-persistence.log`).

**Synced at:** `70d28515ac0f02fcb822de8d13f2987f1eb05d3d` (production revision tested; only a queued same-ID import suppresses restore after a failed delete index write).
