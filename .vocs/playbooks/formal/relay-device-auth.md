# Relay device auth

**Property:** Each challenge and socket ticket can be redeemed successfully at most once, and once device revocation resolves, access-token issuance, ticket issuance and ticket consumption for that device cannot succeed.

**Tool:** fast-check model-based property test in `tests/formal-relay-device-auth.test.ts`.

**Covers:** `issueChallenge`, `issueAccessToken`, `issueSocketTicket`, `consumeSocketTicket` and `revokeDevice` for one browser device. The check uses real WebCrypto and the shared transactional in-memory store, with an independent model of capability availability and device revocation. It runs concurrent redemption attempts and can pause an admission before its transaction while revocation finishes. The model also requires an unspent capability to work before revocation. It does not cover invalid proofs, expiry, credential rotation, host revocation cascades, route dispatch, or workerd storage semantics. Pairing and enrollment, including their `withStoreKeyLock` helper, are outside this check.

**Paths:** `relay/src/devices.ts`, `tests/formal-relay-device-auth.test.ts`.

**Bounds:** 64 cases, including a fixed example with both concurrent redemptions and revocation ahead of an in-flight admission; at most 24 steps per case and two competing redemptions per step. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-relay-device-auth.test.ts`. The file also runs in the full offline suite.

**Broken-variant proof (2026-12-01):** Temporarily left a redeemed challenge pending. The isolated check exited 1 and shrank to `challenge → redeem challenge concurrently`: two successes instead of one. The mutation was removed and the check passed on unchanged production code.

**Synced at:** `8fa57e6572d51bc9fb00235069ae417b6c46d3eb` (production revision tested; this change adds tests and registration only).
