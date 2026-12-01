# Relay pairing

**Property:** A relay pairing consumes a human decision at most once, never approves a denied or expired claim, and never exceeds the per-account caps on paired browsers or desktops.

**Tool:** fast-check model-based property test in `tests/formal-relay-pairing.test.ts`.

**Covers:** `startPairing`, `claimPairing`, `requestPairing`, `pollPairing`, and `resolvePairing` using real signatures and `memStore`. The model tracks decision eligibility, expected poll receipts, and device inventories. It overlaps duplicate approvals and approvals for the last browser slot, and pauses an approval before its transaction so a poll can expire the claim. It does not cover arbitrary internal await schedules, desktop decision handling, HTTP/socket routing, revocation, or Durable Object storage semantics.

**Paths:** `relay/src/pairing.ts`, `relay/src/devices.ts`, `tests/formal-relay-pairing.test.ts`.

**Bounds:** 64 cases including a fixed replay, expiry, and last-slot race; up to 32 steps and three tracked pairing slots per case, with two free browser slots and either a full or non-full desktop inventory. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-relay-pairing.test.ts`.

**Broken-variant proof (2026-12-01):** Removed the web-device cap check inside the approval transaction. The check exited 1 and shrank to `start(2) → claim(2) → replay(2) → request(0) → request(1) → replay(0) → replay(1)`: the last step minted an eleventh browser instead of refusing. Restored the check; unchanged production passed.

**Synced at:** `8fa57e6572d51bc9fb00235069ae417b6c46d3eb` (production revision tested; this change adds tests and registration only).
