# Session completion ownership

**Property:** Once a replacement harness runtime starts for an ordinary session, no superseded runtime can publish a completed turn or persist it to that session's transcript.

**Tool:** fast-check model-based property test in `tests/session-stop.test.ts`.

**Covers:** `SessionManager.send`, `stop`, harness-context event ingress, subscriber delivery, and the real `SessionStore` transcript. A scripted adapter drives the oldest, previous, and newest runtime; the model tracks the newest generation independently of production's fence. Current-runtime completions must still be delivered and saved. The transcript is checked both before and after the final Stop flush. This doesn't assert that shutdown completions are suppressed before replacement. It doesn't cover overlapping calls, hung startup/disposal, process restart, controlled sessions, or vendor protocols.

**Paths:** `src/main/session-manager.ts`, `src/main/store.ts`, `src/main/harness/**`, `tests/session-stop.test.ts`.

**Bounds:** 64 cases including a fixed three-runtime example that exercises both stale generations; up to 24 steps per case. CI seed `20261129`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/session-stop.test.ts`. The file also runs in the PR allowlist and full offline suite.

**Broken-variant proof (2026-11-29):** In a detached worktree, bypassed the runtime-current guard only for completed turn events. The isolated L3 case exited 1 and shrank to `send → stop → send → complete oldest`: the subscriber got `completion-3-runtime-0` instead of nothing. The mutant was removed; the unchanged production code passed the full file.

**Synced at:** `972602e372d471ca3c90ea5cd410c96252c9c57d` (production revision tested: the Codex turn admission fix in `src/main/harness/codex-app-server.ts`; `CI=1 npx vitest run tests/session-stop.test.ts` passed 6/6).
