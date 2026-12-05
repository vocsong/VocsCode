# Relay client token retry

**Property:** An authenticated relay REST request retries exactly once with a fresh access token when its first response is 401; otherwise it returns the first response without retrying.

**Tool:** fast-check model-based property test in `tests/formal-relay-client-token-retry.test.ts`.

**Covers:** Real desktop `RelayClient` token acquisition and REST retry with a fake relay. Concurrent initial callers establish the shared starting token; the model predicts token changes and response status from the fake relay's replies and checks the HTTP exchanges after each step. It does not cover concurrent REST retries, token-service failure, clock-based expiration, or a deployed relay.

**Paths:** `src/main/remote/relay-client.ts`, `tests/formal-relay-client-token-retry.test.ts`.

**Bounds:** 64 cases including a fixed example with a second 401 and a successful retry, up to 24 request steps and 2–5 concurrent initial callers. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-relay-client-token-retry.test.ts`.

**Broken-variant proof (2026-12-02):** Omitted cache invalidation on the first 401. With seed `20261201`, the check shrank to two initial callers and one `401 → 200` request (path `0:1:0:2`): the retry sent the stale token instead of doing a fresh challenge and token exchange (`relay-client-token-retry-mutant.log`). The unmutated check passes.

**Synced at:** `6dbd8c6228f5740e4606070ca71313a07d19e3e2` (production revision tested; `RelayClient` itself is unchanged).
