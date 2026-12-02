# Relay device revocation

**Property:** Once `revokeDevice` resolves, no new access-token issuance, ticket issuance or ticket consumption for that device can commit successfully, and an in-flight admission cannot recreate the device record.

**Tool:** fast-check model-based property test in `tests/formal-relay-device-auth.test.ts`.

**Covers:** `revokeDevice`, `issueAccessToken`, `issueSocketTicket` and `consumeSocketTicket` for one browser with a valid access grant, a pending ticket and an unspent signed challenge. The model runs serial revoke and pauses admission before transaction entry, with staged writes in an open transaction, or after commit but before return. It requires the record to be absent at revoke resolution, after both calls settle and after each rejected retry. Admissions that committed first may return late; the returned token or ticket must still be unusable by the modeled admission APIs. `revokeAllExcept` (account-wide kill switch) and `verifyAccessToken` (authenticated-route gate) are both left out, as are host cascades, credential expiry or rotation, route and socket handling, and workerd storage semantics.

**Paths:** `relay/src/devices.ts`, `tests/formal-relay-device-auth.test.ts`, `tests/fake-relay.ts`.

**Bounds:** 64 cases including a fixed example of access-token issuance committing before revoke and returning after it. One revoke per case, with at most one overlapping admission, up to 20 generated retries and three mandatory probes (one per admission API). CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-relay-device-auth.test.ts -t 'relay device revocation is final'`. The file also runs in the full offline suite.

**Broken-variant proof (2026-12-01):** Each scratch mutation exited 1; all three shrank to one race and no generated retries (`relay-device-revocation-mutant-<n>.log`):

1. Falling back to the pre-read device let access-token issuance succeed when revoke finished before its transaction.
2. Moving the consume `lastSeen` write outside its transaction recreated the device when revoke ran after the consume commit.
3. Revoking through the store directly recreated the device when an already-open access-token transaction committed.

The scratch mutations were removed and the check passed on unchanged production code.

**Synced at:** `15ae79b71c76bfdcc4f65297a55c3a60b97f02e1` (production revision tested; this change adds tests and registration only).
