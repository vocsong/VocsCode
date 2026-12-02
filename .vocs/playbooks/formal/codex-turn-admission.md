# Codex turn admission

**Property:** A Codex app-server thread has at most one outstanding `turn/start` until completion; inputs admitted in that window are steered to that turn or queued, and each is delivered exactly once.

**Tool:** fast-check model-based property test in `tests/formal-codex-turn-admission.test.ts`.

**Covers:** The real adapter's `start` and `send` and its turn notifications, using a scripted JSON-RPC transport. The model tracks outstanding wire starts and binds each steer token to the turn outstanding at send time. If that turn completes before delivery, the token must be delivered as input to a later `turn/start`, not steered to a different turn. The generator allows completion before either ID-bearing start signal and a late reply after completion has started the next turn. The generator does not model rejected starts, rejected steers (the scripted server accepts every `turn/steer`; a deferred steer that Codex rejects surfaces only as an error note and is not re-queued), attachment preparation, multi-thread traffic, or process death; focused lifecycle tests separately exercise start rejection and queue metadata.

**Paths:** `src/main/harness/codex-app-server.ts`, `tests/formal-codex-turn-admission.test.ts`, `tests/codex-turn-state.test.ts`.

**Bounds:** 256 cases up to 24 generated steps each, plus a bounded queue drain. A fixed example exercises steering and queueing when the start notification arrives before the response. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-codex-turn-admission.test.ts`.

**Broken-variant proof (2026-12-01):** On base `4649a117`, CI seed `20261201` shrank the original check to `send now → send now`: two outstanding starts on the same thread. It passed on fix `7f5d7e46` with the same seed (`codex-turn-admission-R1-formal-replay.log`). The named deterministic regression also replayed red → green on those pins (`codex-turn-admission-R1-replay.log`); the independent replay confirmed the same result on the rebased branch (`codex-turn-admission-V-replay.log`).

Removing the steer reset in `drainQueue` made the strengthened check fail with the same CI seed. It shrank to `send now → send now → send steer → complete`: turn-1 ended before its ID was known, and when turn-2's ID arrived during the drain, the old steer went to turn-2 instead of starting a later turn (`codex-turn-admission-mutant-2.log`, shrink path `100:2:1:8:12:1`). The check passed again after restoring the reset.

**Synced at:** `98d45117e70f49b25a547c3201475ed4d94a9a83` (production revision tested: the fix rebased onto develop `15ae79b7`, byte-identical to the verified `7f5d7e46`; this follow-up changes only tests and documentation).
