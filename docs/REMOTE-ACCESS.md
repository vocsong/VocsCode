# Remote access: decisions of record

Design decisions and threat model for remote access: the relay, pairing, end-to-end crypto and the
desktop remote host. Source comments cite these section numbers, so keep them.

> **Paired-browser access is retired.** The browser remote client was removed in v0.12.0, and the
> desktop's pairing, end-to-end session bridge, terminal streams, offline mirror, view-only mode
> and remote audit trail were removed after v0.14.0. The relay keeps its pairing and mirror routes
> only for released desktops (v0.14.0 and older) and drops them in a follow-up. This document is the
> decision record for those routes and for the protocol they implement; the desktop's current relay
> connection (Connect with Vocs, MCP control, analytics upload) is described in
> [RELAY.md](RELAY.md), and `code.vocs.io` serves the analytics dashboard
> ([WEB-DASHBOARD.md](WEB-DASHBOARD.md)).

The [retired roadmap](https://github.com/vocsong/VocsCode/blob/f809b44c8daed24772dc195b272b81a44128937b/docs/REMOTE-ACCESS-ROADMAP.md) records earlier rollout decisions and evidence, not current deployment status. For current deployment checks, use the [relay runbook](../relay/README.md).

## 1. The idea

Two very different products hide behind "reach your agents remotely":

- **Remote control** — the sessions still run on *your* machine; the remote client is a window into
  your desktop app.
- **Cloud execution** — sessions run on *our* infrastructure; the user's machine isn't involved.

They differ widely in cost, security and effort. The same protocol serves both, so we start with
the cheap one and keep the door open.

## 2. Three shapes — decision: Model C, build A first

> **Decision:** Model C (hybrid) — build Model A (relay) first; Model B (cloud workspaces) is the
> committed later track that reuses the same protocol and auth. Cheapest path to a working
> product, smallest security surface, nothing thrown away.

| | A: Relay | B: Cloud workspaces |
| --- | --- | --- |
| Where agents run | user's machine | our containers |
| Desktop must be on | yes | no |
| Folders | real local folders, zero sync | clone / sync via git |
| API keys | stay in OS keychain | server-side store (KMS) |
| Harness logins | already logged in on desktop | headless device-code flows per CLI |
| Infra cost | ~zero (relay only) | per-session compute |
| Security surface | small | large (multi-tenant sandboxing) |
| Effort | weeks | months |
| Risk | low | high |

## 4. Target architecture (Model A)

Key idea: **a web client is the existing renderer with a different transport.** The less the
renderer knows about how `window.harness` is backed, the more is reused.

Code: `src/main/remote/` (desktop host), `relay/src/` (relay), `src/main/web-server.ts` (localhost
web client), `src/renderer/src/capabilities.tsx`.

## 5. Protocol & transport

Code: `src/shared/remote-channels.ts`, `src/shared/remote-terminal.ts`,
`src/main/remote/terminal-streams.ts`, `src/main/remote/project.ts`, `relay/src/hub.ts`. Checks:
`tests/remote-channels.test.ts`, `tests/remote-e2e.test.ts`, `tests/remote-terminal-streams.test.ts`,
`tests/remote-frame-budget.test.ts`.

## 6. Auth, pairing, trust

The desktop user is the root of trust. A login proves *who you are* to the relay; pairing proves
*to the desktop* that a specific device may act for you. The relay is untrusted infrastructure: it
routes frames and stores routing metadata only.

### 6.2 Identities and key material

Code: `relay/src/devices.ts`, `src/shared/crypto.ts`. Checks: `tests/relay-core.test.ts`,
`tests/formal-relay-device-auth.test.ts`, `tests/remote-host-lifecycle.test.ts`.

### 6.3 Pairing flow

Code: `relay/src/pairing.ts`, `src/main/remote/host-pairing.ts`, `src/shared/pairing.ts`,
`src/shared/qr.ts`. Checks: `tests/remote-pairing-approval.test.ts`,
`tests/formal-relay-pairing.test.ts`.

| Step | Why it exists |
| --- | --- |
| 5-min single-use code | Limits the claim window; desktop confirmation is still required if the code leaks |
| Desktop confirm prompt | Possession ≠ trust; the human approves the actual device |
| Per-device keypairs | Revoking one device breaks nothing else; private keys never cross the wire |
| Tokens bound to signing keys | An access token is issued only for a signature by the device key; the refresh credential alone authorizes nothing |
| E2E under the relay | Established session payloads are opaque; a compromised relay can still deny service, misroute and manipulate pairing metadata |

#### 6.3.1 Connect with Vocs: no secret, no code

Code: `relay/src/account.ts`, `relay/src/enrollment.ts`, `src/web/screens/ConnectScreen.tsx`.
Checks: `tests/relay-account.test.ts`. Rollout rules for the landing (`vocs.io` repo):

- The landing's `VOCS_ACCOUNTS` map preserves established relay IDs (`vocs-v1`, `github:<id>`). Do
  not remap one without a data migration.
- Deploy and verify the compatible relay release before setting `PUBLIC_CODE_ACCOUNTS=true` on the
  landing, and qualify the incumbent account and two separate test accounts before wider rollout.
- To pause self-service access, turn off only that flag, not the `AUTH_GATE_MODE` gate. Pausing
  ends self-service **browser** sessions, not established desktop device credentials; leave the
  compatible relay in place so devices can still be identified and revoked.
- Removing a mapping invalidates the previous browser session; with public access on, a fresh
  login receives only the new, separate tenant. Use Vocs Login suspension to block a subject
  entirely, and revoke its paired devices separately if needed.
- The flag does not enable desktop MCP.

### 6.4 What the relay stores

- Pairing codes are plaintext lookup keys with an enforced TTL and single-use state. Hashing a
  40-bit code at rest would not resist offline guessing, and a code alone cannot pair, so it is
  not done.
- **Never:** plaintext session payloads, keys, transcripts. Analytics snapshots are the stated
  exception: readable aggregates by decision ([WEB-DASHBOARD.md](WEB-DASHBOARD.md) decision 1).

### 6.5 Session lifecycle and revocation

Code: `relay/src/devices.ts`, `src/main/remote/host.ts`, `src/main/remote/audit.ts`. Checks:
`tests/relay-core.test.ts`, `tests/remote-host-lifecycle.test.ts`, `tests/remote-audit.test.ts`.

## 7. Threat model

This turns a local app into an internet-facing control plane for code execution — the security bar
must go up, not sideways:

- **Compromised remote client → code exec on the user's machine.** Mitigations: account-scoped
  registries, device pairing with explicit desktop-side confirmation, per-device revocable tokens,
  approval parity (dangerous commands always prompt, even remotely), timeout = default-deny on
  approvals, optional view-only mode, and an audit log.
- **Compromised or malicious relay.** Established e2e session frames and approval decisions are
  encrypted and signed by paired devices; the relay holds no session keys. It can still deny
  service, replay or misroute unauthenticated handshake metadata and interfere with pairing. The
  desktop confirmation and device identity checks matter; an access cookie alone does not secure
  the relay.
- **A Connect with Vocs link someone else sent (§6.3.1).** Signing in and clicking **Add this
  computer** on it would register the sender's desktop into the account. Mitigations: the page asks
  first and names the risk, it shows a check code the real desktop displays next to the button that
  opened it, owner writes are same-origin only, and a browser still reaches a computer only after
  that computer's Allow. Registered computers are listed in Settings and can be revoked.
- **Load on the public relay.** `relay/src/edge.ts`, `relay/src/rate.ts`; `tests/relay-edge.test.ts`.

## 8. The honest list of hard problems

- **8.2 Two clients driving one session.** Concurrent typing into the same session needs rules;
  last-writer-wins on input plus the existing queued sends may be enough.
- **8.5 Transcript replay size.** `src/shared/transcript-page.ts`; `tests/transcript-page.test.ts`.
  The desktop window pages the same way but gets whole items; who asks decides that, never the
  request (`tests/transcript-parts.test.ts`).

## 9. Cloud workspaces (Model B) — committed later track

Reuses the protocol, auth and server-side trust that Model A builds. New: a per-user sandbox with
the harness runtimes (sized per active session), headless harness logins, server-side secrets with
KMS, folder onboarding via git clone and selective sync, and per-minute metering with sandbox
teardown and snapshot/restore. A separate program: months, not weeks.

## 10. Phasing and sizing

Phase labels that source comments cite: P0 transport extraction; P1 localhost web client; P2
pairing, relay and desktop remote host; P3 interactive remote chat; P3.5 terminal over the relay;
P4 hardening (device management, offline mirror, audit log, view-only mode).

## 11. Decisions and open questions

- **Desktop must be online for remote control.** Accepted for v1; always-on arrives with cloud
  workspaces.
- **Personal first, product later.** Signup, billing and account recovery stay on the
  productization track.
- **e2e encryption: default and mandatory.** Not a setting; no TLS-only mode ships. Relay-side
  debugging is metadata-only; a dev-only bypass of the AEAD layer is allowed, never as a
  user-facing toggle.
- **One origin.** `code.vocs.io` is the landing; the signed-in page and the relay's `/v1` (REST
  and `/v1/ws/*` sockets) share that origin. Cloudflare binds a hostname to one Worker, and path
  routes to a second Worker on the same host depend on route precedence, so the landing Worker
  keeps the custom domain and forwards to the relay through a service binding. One cookie scope,
  no CORS, no second DNS record. The earlier `app.code.vocs.io` split is dropped.
- **Responsive from day one.** Phones are a first-class surface for what `code.vocs.io` serves,
  not a degraded view.
- **Desktop Allow, always.** Every pairing needs the desktop-side Allow, whether it starts from a
  code or from a signed-in request; silent auto-approve never ships.
- **Non-goals for now.** Billing and signup, native mobile apps, cloud workspaces (§9), and any
  change to the desktop's permission ladder — remote access reuses it unchanged.
