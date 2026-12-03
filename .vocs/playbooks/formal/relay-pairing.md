# Relay pairing

**Property:** A relay pairing consumes a human decision at most once, including overlapping signed Deny and Approve or two Approves for the same claim. A winning Deny mints neither device. The relay never turns a Deny signature into an approval or approves a denied or expired claim, and never exceeds the per-account caps on paired browsers or desktops.

**Tool:** fast-check model-based property test in `tests/formal-relay-pairing.test.ts`.

**Covers:** `startPairing`, `claimPairing`, `requestPairing`, `pollPairing`, and `resolvePairing` using real signatures and `memStore`. The model tracks decision eligibility, poll receipts, and device inventories by desktop identity. It checks that submitting a Deny signature as an approval returns `forbidden` and mints neither device. For an eligible claim, it starts Deny before a competing Approve or starts a rival Deny or Approve while the first approval's fake-store transaction is awaiting storage. It checks that only the first decision succeeds in these schedules, that polling reports its outcome, and that neither inventory grows when Deny wins. It also overlaps approvals for the last browser slot and approvals from two distinct new desktops for the last desktop slot with room for both browsers. It pauses an approval before its transaction so a poll can expire the claim. It does not cover other signature substitutions or malformed signatures, poll-token theft or credential decryption, arbitrary await schedules, multiple accounts, desktop decision handling, HTTP/socket routing, revocation, or Durable Object storage semantics.

**Paths:** `relay/src/pairing.ts`, `relay/src/devices.ts`, `tests/formal-relay-pairing.test.ts`.

**Bounds:** 64 cases, including fixed examples for same-claim decision races (both mixed orderings and duplicate Approve), expiry, decision binding, and both last-slot races. Up to 32 steps and three tracked pairing slots per case, with a distinct new desktop identity per slot. Each case starts with two free browser slots and one, four, or five registered desktops. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-relay-pairing.test.ts`.

**Broken-variant proof (2026-12-01):** Removed the web-device cap check inside the approval transaction. The check exited 1 and shrank to `start(2) → claim(2) → replay(2) → request(0) → request(1) → replay(0) → replay(1)`: the last step minted an eleventh browser instead of refusing. Restored the check; unchanged production passed.

**Broken-variant proof (2026-12-02):** Both scratch variants exited 1 with CI seed `20261201`:

- **Decision binding** (`relay-pairing-mutant-2.log`): Allowed verification against either decision value. With one registered desktop, the check shrank to `start(0) → claim(0) → flip deny(0)` (path `1:0:14`): a Deny signature submitted as an approval resolved instead of returning `forbidden`.
- **Desktop cap** (`relay-pairing-mutant-3.log`): Removed the desktop cap check inside the approval transaction. With four registered desktops and two free browser slots, the check shrank to `start(1) → claim(1) → start(2) → claim(2) → race(1)` (path `1:3:1:1:23`): both distinct desktops were approved instead of just one, admitting a sixth desktop.

Both scratch variants were discarded; unchanged production passed.

**Broken-variant proof (2026-12-02, R2):** Bypassed the per-code lock in `resolvePairing` in a scratch copy. With CI seed `20261201`, the check exited 1 and shrank to `start(0) → claim(0) → approve ∥ deny(0)` (path `0:13`): both decisions reported success instead of one (`relay-pairing-mutant-r2.log`). The scratch copy was discarded; unchanged production passed (`relay-pairing-R2-baseline.log`, `relay-pairing-R2-tests.log`).

**Synced at:** `15ae79b71c76bfdcc4f65297a55c3a60b97f02e1` (`origin/develop`; production is unchanged).
