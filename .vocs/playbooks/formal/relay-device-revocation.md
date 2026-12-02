# Relay device revocation

**Property:** Once `revokeDevice` resolves, no new challenge or access-token issuance, access-token verification, ticket issuance or ticket consumption for that device can succeed, and an in-flight admission cannot recreate the device record.

**Tool:** fast-check model-based property test in `tests/formal-relay-device-auth.test.ts`.

**Covers (2026-12-02):** `revokeDevice`, `issueChallenge`, `issueAccessToken`, `verifyAccessToken`, `issueSocketTicket` and `consumeSocketTicket` for one browser. Verification races age `lastSeen` enough to reach the transactional write while the access grant stays live; the unrelated ticket expires in those cases. The model runs serial revoke and pauses admission before transaction entry, with staged writes in an open transaction, or after commit but before return. It requires the record to be absent at revoke resolution, after both calls settle and after each rejected retry. Admissions that committed first may return late; any returned challenge, access token or ticket is used in the post-revoke probes. The model leaves out `revokeAllExcept`, races on the read-only verification path, host cascades, expiry and rotation as properties, route and socket handling, and workerd storage semantics.

**Paths:** `relay/src/devices.ts`, `tests/formal-relay-device-auth.test.ts`, `tests/fake-relay.ts`.

**Bounds:** 64 cases including seven fixed examples: late return of a committed access-token issuance, and all three pause points for each of challenge issuance and access-token verification. One revoke per case, with at most one overlapping admission, up to 20 generated retries and five mandatory probes (one per admission API). CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-relay-device-auth.test.ts -t 'relay device revocation is final'`. The file also runs in the full offline suite.

**Broken-variant proof (2026-12-01):** Each scratch mutation exited 1; all three shrank to one race and no generated retries (`relay-device-revocation-mutant-<n>.log`):

1. Falling back to the pre-read device let access-token issuance succeed when revoke finished before its transaction.
2. Moving the consume `lastSeen` write outside its transaction recreated the device when revoke ran after the consume commit.
3. Revoking through the store directly recreated the device when an already-open access-token transaction committed.

The scratch mutations were removed and the check passed on unchanged production code.

**Round 3 verification (2026-12-02):** The expanded check was run on unchanged production (`relay-device-auth-R3-tests.log`). The lead then ran the round 3 broken variant independently: with `issueChallenge` reduced to a plain `store.get` → `store.put` outside a transaction, the check exited 1 and shrank to `before transaction → issue challenge` (seed `20261201`; `relay-device-revocation-mutant-r3.log`). The mutation was reverted and the worktree left clean.

**Synced at:** `ef8d629afdf1b404e15d1831e062414e78064d59` (production revision tested; round 3 changes only tests and documentation).
