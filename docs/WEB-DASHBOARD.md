# Unified analytics dashboard on code.vocs.io

Decisions of record for the signed-in dashboard at `code.vocs.io/dashboard`. Source comments cite
these section numbers, so keep them.

## 1. Decisions of record

| # | Question | Decision |
| --- | --- | --- |
| 1 | How data reaches the web | Each desktop **uploads a snapshot** to its account on the relay. Signing in with Vocs Login is enough to see every computer, including ones that are asleep or off. The relay can read the aggregates (Cloudflare encrypts at rest). This is not end-to-end encryption. |
| 2 | The existing web remote client | **Removed** (session view, composer, terminal, browser pairing). The relay's pairing, mirror and control endpoints stay for now; the MCP track may build on them. |
| 4 | Projects on several computers | **Merged by folder name**, with a per-computer split. A same-name clash between unrelated projects is an accepted edge case. |
| 5 | Desktop Analytics screen | **Unchanged** (local only). The combined view is web only. A combined view on the desktop is a possible follow-up. |

## 2. What the user sees

Code: `src/web/dashboard/Dashboard.tsx`. Checks: `tests/web-dashboard.test.tsx`,
`tests/e2e.web-dashboard.test.ts`.

## 3. Snapshot format

A Durable Object value is capped near 2 MB and the production `analytics.json` is 7.1 MB and
unbounded, so the snapshot is split into parts. Code: `src/shared/analytics/snapshot.ts`,
`snapshot-wire.ts`, `combine.ts`. Checks: `tests/analytics-snapshot.test.ts`.

## 4. Relay

Code: `relay/src/analytics.ts`, with its routes in `relay/src/routes.ts` and `relay/src/edge.ts`.
Checks: `tests/relay-analytics.test.ts`.

## 5. Desktop

Code: `src/main/remote/analytics-sync.ts`. Checks: `tests/analytics-sync.test.ts`,
`tests/formal-analytics-sync.test.ts`.

**Remote panel cleanup (not built; its own PR).** Remove the browser-pairing link/QR, the pairing
request, view-only mode and the transcript-mirror toggle. Keep **External MCP control**
(`ControlSettings`), the device list with Revoke all, and anything the MCP track depends on. Stop
mirror uploads and send a one-time `DELETE /v1/mirror` on upgrade. `tests/remote-ui.test.tsx` and
`e2e.remote` follow.

## 6. Web (`src/web`)

Code: `src/web/`, `vite.config.web.ts`, `relay/public/_headers`, `relay/src/legacy-app.ts`, and
`WEB_RENDERER_ALLOWLIST` in `scripts/check-imports.mjs`. Checks: `tests/relay-page-layout.test.ts`,
`tests/web-bundle.test.ts`.

## 9. Coordination and open items

- **MCP / Dots track** edits `relay/src/routes.ts`, `edge.ts` and the Remote panel too. Rebase
  carefully, and do not remove relay pairing, mirror or control endpoints in this track.
- **Dev profile:** a `Vocs Code (Dev)` build connected to the production relay registers as its
  own computer, named after the machine like the installed app, so the two cards share a name
  (they differ in app version). Not addressed yet; renaming a computer is a possible follow-up.
