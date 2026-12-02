# E2E frame replay

**Property:** On reconnect, the relay delivers the offline batch once and in order before forwarding live data to the browser socket.

**Tool:** fast-check model-based property test in `tests/formal-e2e-frame-replay.test.ts`.

**Covers:** The ordering model drives real Hub routing through sends, closes, and reconnects, checking socket delivery after every command. It can inject live data during the first device read, queue read, queue delete, transaction commit, or final device read. Reconnect is observed at the socket, not after decryption across session keys. The model excludes overflow, storage errors, competing upgrades for one device, and eviction. Separate regressions cover revocation, storage-error recovery, the atomic claim, and live frames above offline caps. `npm run test:relay-do` covers persisted queue recovery across eviction and drives both Hub entry points with a forced interleaving; it does not establish that workerd naturally schedules that interleaving. The same Node test file keeps a companion browser sequence model that exercises real sealing, decryption, and replay rejection with reordered, duplicated, and dropped frames within one session.

**Paths:** `relay/src/hub.ts`, `relay/src/worker.ts`, `relay/src/web-client.ts`, `src/main/remote/host-session-bridge.ts`, `src/shared/e2e-session.ts`, `tests/formal-e2e-frame-replay.test.ts`. Hub entry point regression: `relay/tests/worker.test.ts`.

**Bounds:** 64 runs per model, up to 24 commands per sequence with up to five live sends per drain, plus fixed examples. CI seed `20261201`; local runs use fast-check's random seed. This is bounded generated testing, not exhaustive proof.

**Recheck:** In Git Bash: `CI=1 npx vitest run tests/formal-e2e-frame-replay.test.ts`. In PowerShell: `$env:CI = '1'; npx vitest run tests/formal-e2e-frame-replay.test.ts`.

**Broken-variant proof (2026-12-01):** The original ordering failure was `send → open while live`, which delivered `[1, 0]` instead of `[0, 1]`. The deterministic example replayed red on branch base `ae86299b04cf23bf23b5fa1f6a38f360babcf3ae` and green on the production revision below (`e2e-frame-replay-R1-replay.log`). An uncached Hub router and clearing the drain immediately after the transaction each reproduced `[1, 0]`; the latter needed only an offline send and a live send during the final device read (`e2e-frame-replay-mutant-2.log`, `e2e-frame-replay-mutant-3.log`). Deferring queue deletion until after delivery replayed the batch twice on competing upgrades (`e2e-frame-replay-R1-non-atomic.log`). In the companion browser model, changing the watermark check from `<=` to `<` made `publish pair → duplicate oldest` accept `[0, 0]` instead of `[0]` (`e2e-frame-replay-mutant-4.log`). All mutants were reverted.

**Synced at:** `50dcea1ca4cbbf4d10a3a883ae318972c4a0bf49` (production revision tested; the relay keeps live data in order without applying offline caps to successful drains and recovers eligible frames on storage errors).
