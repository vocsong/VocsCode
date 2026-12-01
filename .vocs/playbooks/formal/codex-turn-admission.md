# Codex turn admission

**Property:** A Codex app-server thread has at most one outstanding `turn/start` until completion; inputs admitted in that window are steered to that turn or queued, and each is delivered exactly once.

**Tool:** fast-check model-based property test in `tests/formal-codex-turn-admission.test.ts`.

**Covers:** The real adapter's `start` and `send` and its turn notifications, using a scripted JSON-RPC transport. The model tracks outstanding starts and unique input tokens from the wire, including a late reply after completion has started the next turn. The generator does not model rejected starts, attachment preparation, multi-thread traffic, or process death; focused lifecycle tests separately exercise start rejection and queue metadata.

**Paths:** `src/main/harness/codex-app-server.ts`, `tests/formal-codex-turn-admission.test.ts`, `tests/codex-turn-state.test.ts`.

**Bounds:** 64 cases up to 24 generated steps each, plus a bounded queue drain. A fixed example exercises steering and queueing when the start notification arrives before the response. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-codex-turn-admission.test.ts`.

**Broken-variant proof (2026-12-01):** On the pre-fix code, CI seed `20261201` shrank to `send now → send now`: two outstanding start IDs (`turn-1` and `turn-2`) on the same thread. The same unchanged property passed with that seed on fix `2f658d36`. The named deterministic regression also replayed red → green against the pinned develop base and fix.

**Synced at:** `6ea64f1711364e0789b09bb6ff8f306e0ded2e37` (the fix's develop-side parent, i.e. branch merge base; the fix's direct parent is the test commit).
