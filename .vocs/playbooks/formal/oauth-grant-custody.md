# OAuth grant custody

**Property:** Each refresh or device grant issued in the modeled sign-in is handed off exactly once or sent for revocation exactly once, never both; the authorization code is exchanged at most once.

**Tool:** fast-check model-based property test in `tests/formal-oauth-grant-custody.test.ts`.

**Covers:** The real `authorize`, token-response inspection, `takeDeviceGrant`, `takeRefreshGrant`, and `clear`, with the SDK and a real loopback callback. The model tracks issuance, body delivery, cancellation, refusal, and observed grant disposition independently. The fake issuer gates headers and body delivery; a deterministic example also exercises dynamic registration followed by abort and clear before headers. The check observes the revocation callback, not issuer-side revocation. It does not cover renewal, overlapping sign-ins, or replies lost on the wire or past the detached request's 30 s deadline.

**Paths:** `src/main/mcp/oauth.ts`, `tests/formal-oauth-grant-custody.test.ts`.

**Bounds:** 64 runs per grant kind with up to 16 steps per run and a fixed `headers → clear → body → take` example. CI seed `20261201`; local runs use fast-check's default random seed. Bounded generated testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-oauth-grant-custody.test.ts`.

**Broken-variant proof (2026-12-01):** Pre-fix production failed the refresh property at `abort → headers` (seed `20261201`, shrink path `4:4`): the issued grant had no disposition after final clear and drain. The full file passed after the fix. Pinned replay independently confirmed the deterministic dynamic-registration example failed on the pre-fix base and passed on the fix.

**Synced at:** `bd0ab02bb0dcdfb2d7792fe10a62841515dc5938` (production revision tested; refresh-keeping exchanges retain the existing bounded detachment and preserve the issuing client ID for late revocation).
