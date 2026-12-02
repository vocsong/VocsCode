# Relay device auth

**Property:** Each challenge and socket ticket can be redeemed successfully at most once.

**Tool:** fast-check model-based property test in `tests/formal-relay-device-auth.test.ts`.

**Covers:** `issueChallenge`, `issueAccessToken`, `issueSocketTicket` and `consumeSocketTicket` for one browser device. The check uses real WebCrypto and the shared transactional in-memory store, with an independent model of capability availability. It retains every issued proof and ticket. Generated resubmissions can select any issuance; only the current, unredeemed credential may succeed. Fixed cases check that an earlier redeemed credential and a superseded unredeemed credential are both rejected without consuming the current one. Sequential and concurrent replays of the newest credential are also checked. `revokeDevice` is covered by the separate [revocation check](relay-device-revocation.md). `revokeAllExcept` and `verifyAccessToken` are left out, as are invalid proofs, expiry, credential rotation, pairing and enrollment (including `withStoreKeyLock`), route dispatch and workerd storage semantics.

**Paths:** `relay/src/devices.ts`, `tests/formal-relay-device-auth.test.ts`, `tests/fake-relay.ts`.

**Bounds:** 64 cases, including three fixed examples covering replacement, historical resubmission, and concurrent redemption followed by replay; at most 24 steps per case and two competing redemptions per step. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-relay-device-auth.test.ts -t 'relay device challenges and socket tickets are single-use'`. The file also runs in the full offline suite.

**Broken-variant proof (2026-12-01):** Temporarily left a redeemed challenge pending. The isolated check exited 1 and shrank to `challenge → redeem challenge concurrently`: two successes instead of one. The mutation was removed and the check passed on unchanged production code.

**Broken-variant proofs (2026-12-02):** Removed each credential-match check separately in a scratch copy. Both runs exited 1 on fixed counterexamples: `challenge → challenge → resubmit proof [0]` and `challenge → redeem challenge → issue ticket → issue ticket → resubmit ticket [0]`. Each got one success instead of zero. Both mutations were reverted; unchanged production passed. Logs: `relay-device-auth-mutant-r2-1.log`, `relay-device-auth-mutant-r2-2.log`, and `relay-device-auth-R2-tests.log`.

**Synced at:** `15ae79b71c76bfdcc4f65297a55c3a60b97f02e1` (production revision tested; this change adds tests and registration only).
