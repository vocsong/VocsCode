# E2E frame replay

**Property:** A browser accepts each sealed frame sequence number at most once and only in increasing order within a session, and the relay delivers the offline queue before live data on reconnect.

**Tool:** fast-check model-based property tests in `tests/formal-e2e-frame-replay.test.ts`.

**Covers:** Real host sealing, Hub routing, and browser decryption and sequence checks under reordered, duplicated, and dropped frames. A second model checks Hub socket delivery under offline sends, close, and reconnect with a concurrent live send. The models check the outcome after each command. Reconnect is observed at the socket, not after decryption across session keys. The models do not cover queue overflow, storage failures, multiple simultaneous browsers for one device, or Durable Object eviction; `npm run test:relay-do` separately covers eviction and persisted queue recovery.

**Paths:** `relay/src/hub.ts`, `relay/src/worker.ts`, `relay/src/web-client.ts`, `src/main/remote/host-session-bridge.ts`, `src/shared/e2e-session.ts`, `tests/formal-e2e-frame-replay.test.ts`.

**Bounds:** 64 runs per property, up to 24 commands per generated sequence, with a fixed example for each property. CI seed `20261201`; local runs use fast-check's random seed. This is bounded generated testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-e2e-frame-replay.test.ts`.

**Broken-variant proof (2026-12-01):** With production at `c0f4fb682fd00fdce74950df7064415f8309ff2c`, the ordering property shrank to `send → open while live` (seed `20261201`, path `0:1:0`): the socket received `[1, 0]` instead of `[0, 1]`. The deterministic example failed with the same assertion on that pinned base and passed on the fix in regression replay. The unchanged properties passed on the fix.

**Synced at:** `9c243fff18444fa840e546dcadc1c95db57d8d19` (production revision tested; the relay buffers live data during the offline queue drain, and the formal file passed 4/4).
