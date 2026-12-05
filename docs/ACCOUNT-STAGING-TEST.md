# Vocs account + Hub catalog: staging desktop acceptance

Manual acceptance on a real PC against the staging realm. Production is the default realm; launch
with `VOCS_CODE_ACCOUNT_REALM=staging` ([OPERATIONS.md](OPERATIONS.md)). See the offline coverage in [TESTING.md](TESTING.md#which-suite-a-change-must-keep-passing).

## Conduct

- No token, authorization code, verifier, cookie, credential or authorization URL goes into a screenshot, issue, log attachment or chat. Report safe status and timestamps only.
- Use an isolated app profile (a fresh `VOCS_CODE_USER_DATA`). Sign in only with your own already-authorized staging account. Do not enroll a new passkey, create an extra live account or reuse another person's staging session.
- No coding prompt is needed. Do not add an OpenRouter key or enable speech/audio execution.
- An empty catalog may be correct: shared identity and current Hub membership are separate gates. Do not insert live permission rows or bypass admission just to make the screen show a connection.

## Live-only checks

Open **Settings → Connections → Vocs account**, then **Sign in to staging**.

| Case | Expected result |
| --- | --- |
| Explicitly start sign-in | System browser opens the pinned staging issuer, not an embedded login form. Consent names Vocs Code and catalog-only access. |
| Complete sign-in and consent | Loopback completes; safe account/catalog status appears. No raw credential reaches renderer-visible state. |
| **Connect OpenRouter**, start a new session, ask for the OpenRouter model list | The session has `vocs-openrouter` tools and `openrouter_models` answers. Do not run speech: it needs separate approval on the Hub. |
| Revoke the test connection on the staging Hub dashboard, then use `openrouter_models` after the cached access token expires | On renewal, Vocs Code says “Disconnected on mcp.vocs.io — connect again” and clears the saved Hub grant. |
| Revoke the kept test sign-in's device under **Account & security**, then refresh or restart | Vocs Code says “Your sign-in ended. Sign in again.” and clears the saved sign-in. |

Run the revocation cases only with staging authorization, on the connection and device created for this run. Offline tests with simulated refusals do not prove that revocation propagates from either staging service.

## If sign-in is refused

Two separate staging databases gate this flow, and either one can refuse it:

- **Identity (Vocs Login staging, D1 `vocs-login-staging`).** Admission needs a live `vocs_invitation` row: not revoked and not past `expires_at`. Invitations expire, so an account that worked last week can be refused today; the app then shows "Sign-in or catalog access could not be completed" within seconds. Check with an aggregate-only query, never printing emails: `SELECT datetime(expires_at/1000,'unixepoch'), revoked_at FROM vocs_invitation`. Renewing an invitation is an operator action; scope it to the intended row.
- **Hub (D1 `vocs-mcp-staging-login`).** Sign-in succeeds but the app says the account has no staging Hub catalog access. The catalog needs `dashboard:manage` in `hub_login_permission`, and OpenRouter also needs `models:read`. Setting `hub_login_principal.disabled_at` suspends the account without deleting grants.

## What a passing cloud fixture does not establish

Local protocol/IPC/UI tests validate synthetic callbacks, token isolation, schema checks and races. They do not prove your PC's browser handoff, Windows firewall/loopback behavior, OS accessibility or real-account consent. If a cloud Electron launch is blocked, the PR stays draft pending the actual PC run. Do not bypass app single-instance or sandbox behavior to claim a real app pass.

Record tested commit, OS, commands, executed test counts and manual outcomes. Screenshots show safe UI only.
