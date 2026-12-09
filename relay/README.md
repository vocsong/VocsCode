# Vocs relay

The service behind the desktop's relay connection (see [docs/RELAY.md](../docs/RELAY.md)): Connect
with Vocs registration, External MCP control and the analytics dashboard.

**Paired-browser access is retired on the desktop.** From the first release after v0.14.0, desktops
no longer pair browsers, relay end-to-end encrypted browser sessions or upload transcript mirrors.
The relay's pairing, mirror, `/v1/ws/client`, `/v1/ws/ticket`, `/v1/owner/hosts` and
`/v1/owner/pair-request` routes stay only because released desktops (v0.14.0 and older) still call
them; they are removed in a follow-up once those desktops are gone
([docs/RELAY.md](../docs/RELAY.md#retired-paired-browser-access)). Their decisions of record are in
[docs/REMOTE-ACCESS.md](../docs/REMOTE-ACCESS.md).

## Deploy and recovery

Releases deploy through `.github/workflows/deploy-relay.yml`
([RELEASING.md](../docs/RELEASING.md#shipping-a-release)).

- The protected GitHub environment `relay-production` holds `CLOUDFLARE_API_TOKEN` (an "Edit
  Cloudflare Workers" token limited to this account) and `CLOUDFLARE_ACCOUNT_ID`, admits release
  tags only, and waits for the owner's approval.
- **Manual deploy or recovery:** from a release tag's checkout, not an unmerged branch, run the
  verification steps of `deploy-relay.yml` in order, then `npx wrangler deploy` from `relay/`.
- **Bad deployment:** `wrangler versions list` and `wrangler rollback` from `relay/`, then
  investigate before redeploying.
- **Landing.** The landing Worker at `code.vocs.io` is a separate repo and deployment (`vocs.io`:
  `npm run deploy:code`); a relay deployment does not update it. Deploy the relay first, then the
  landing with the same `ACCOUNT_ASSERTION_SECRET`; never enable additional logins between those
  deployments.
- After any relay or landing deploy, run the [live verification checklist](#live-verification-checklist).

Gotchas:

- **Never kill a `wrangler` process.** A forced kill mid-write zero-fills
  `%APPDATA%\xdg.config\.wrangler\config\default.toml`, after which every API-backed command fails
  with `Invalid TOML document`; recovery is `npx wrangler login`.
- A running `wrangler dev` holds files under `node_modules` open: stop it before `npm ci`, or the
  install fails with EBUSY and can leave `node_modules` half removed.

## Live verification checklist

Run after any relay or landing deploy:

```bash
B=https://code.vocs.io
curl -s -o /dev/null -w '%{http_code}\n' "$B/"                       # 200 landing
curl -s -o /dev/null -w '%{http_code}\n' "$B/dashboard/"             # 302 to /login when signed out
curl -s -o /dev/null -w '%{http_code}\n' "$B/v1/devices"             # 401 without an access token
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$B/v1/pair/start" \
  -H 'content-type: application/json' -d '{"hostPub":{}}'            # 403 without the enroll secret
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$B/v1/ws/ticket"   # 401
curl -s -o /dev/null -w '%{http_code}\n' "$B/v1/owner/hosts"         # 401 signed out
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$B/v1/pair/claim"  # 401 without a signed-in account assertion
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$B/v1/token/challenge?device=w_x" \
  -H 'authorization: Bearer nope'                                    # 401
curl -sI "$B/dashboard/" | grep -iE '^(x-frame|referrer|x-content|cross-origin|permissions|content-security-policy|cache-control)'
```

Then, by hand:

- Test sign-in, callback, session expiry and sign-out in a browser, and confirm a valid cookie
  serves `/dashboard/` with CSP; unauthenticated assets and code claims must still be refused.
- Connect a desktop on the released version from **Settings → MCP control** (**Settings → Remote
  access** on v0.14.0 and older): it shows `online`,
  lists itself under Your computers (Paired devices on v0.14.0 and older) and appears on the dashboard. Then run the two-account isolation
  check before admitting more accounts.
- Confirm the relay's `workers.dev` hostname does not answer.
- Still owed (owner): remove orphaned host devices and smoke leftovers in Settings → MCP control
  (Remove all if in doubt), after updating each desktop.

## Request budgets

See `src/edge.ts` (limits in `wrangler.jsonc`, checks in `tests/relay-edge.test.ts`).

## Enrollment secret

`ENROLL_TOKEN` is described in the [secret inventory](#secret-inventory). New accounts enroll via
**Connect with Vocs**; never give them the incumbent's manual secret. A leaked secret can request
pairing codes (a desktop still approves), so rotate it. Rotation does not revoke devices: to cut
off a lost or compromised device use Remove, or Settings → MCP control → Remove all.

To rotate it:

1. Prepare a new independent, high-entropy secret in the approved secret manager; never put the
   value in the repo, a shell command line, CI output or a ticket.
2. From `relay/`, run `npx wrangler secret put ENROLL_TOKEN` and enter the value at its interactive
   prompt. An unauthenticated `/v1/pair/start` must still answer 403.
3. In the vocs.io repo, run `npx wrangler secret put RELAY_ENROLL_TOKEN -c code/wrangler.jsonc` with
   the same value; owner routes refuse requests if the copies differ.
4. A desktop the relay no longer recognizes (revoked, or pointed at a different relay) registers
   again with Connect with Vocs. Current desktops have no field for the secret; only released
   desktops (v0.14.0 and older) on the legacy account that never paired could still use it. Confirm
   no temporary device remains in the device list.

If a rollout goes wrong, re-enter the new value on the affected released desktop (or update it and
use Connect with Vocs); do not roll back to a value suspected of compromise. A Worker code rollback does not restore an old secret.

## Account routing secrets

`ACCOUNT_ASSERTION_SECRET` (at least 32 random bytes) must match on both Workers. From `relay/`, run
`npx wrangler secret put ACCOUNT_ASSERTION_SECRET`; in the vocs.io repo run
`npx wrangler secret put ACCOUNT_ASSERTION_SECRET -c code/wrangler.jsonc`. Enter the same value at
each interactive prompt. A rotation needs coordinated updates and refuses signed-in account routes
while the values differ; verify `/v1/me`, owner routes and two-account separation before adding
users. It is never entered on desktops.

`DEVICE_ROUTE_SECRET` (at least 32 random bytes) is relay-only. Provision it with
`npx wrangler secret put DEVICE_ROUTE_SECRET` before account onboarding. Keep it stable: changing it
without a versioned device-id migration makes existing non-legacy device ids unroutable.

## Secret inventory

| Secret | Where | Used by | Rotation |
| --- | --- | --- | --- |
| `ENROLL_TOKEN` | relay Worker secret; the landing holds a copy as `RELAY_ENROLL_TOKEN` | legacy `vocs-v1` manual enrollment and signed owner routes | [runbook](#enrollment-secret); paired desktops keep working |
| `ACCOUNT_ASSERTION_SECRET` | identical secret on landing `vocs-code` and relay `vocs-relay` | signed account assertions | rotate both Workers together; a mismatch fails closed |
| `DEVICE_ROUTE_SECRET` | relay `vocs-relay` only | MACed tenant routing hints in new device ids | do not rotate without a versioned device-id migration |
| Device refresh credentials | desktop secret store | buying access tokens, with a device-key signature | revoke the device; Connect with Vocs again |
| `SESSION_SECRET` | landing `vocs-code` Worker secret | session and OAuth state signing | invalidates all sessions |
| `VOCS_ACCOUNTS` | landing Worker secret | existing mappings `<vocs subject>=<relay account id>`; the owner maps to `vocs-v1` | never remap an account without a data migration; revoke devices separately |
| `vocs-code-web` SSO client | Vocs Login `vocs_sso_client` row | the landing's sign-in handoff | disable the row to stop new sign-ins |
| `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` | protected GitHub `relay-production` environment secrets | relay deploy workflow | rotate in the Cloudflare dashboard |

Never put a production value in a repository, command argument, log, ticket or transcript.

## Local development

```bash
cd relay && npx wrangler dev   # http://localhost:8787
```

Put `ENROLL_TOKEN`, `ACCOUNT_ASSERTION_SECRET` and `DEVICE_ROUTE_SECRET` in a gitignored `.dev.vars`
to exercise signed-in multi-account routes, and start a development build with
`VOCS_CODE_RELAY_URL=http://localhost:8787`.
