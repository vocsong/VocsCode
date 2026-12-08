---
id: convention/relay-http-surface-is-a-deny-by-default-route-table
title: Relay HTTP surface is a deny-by-default route table
kind: convention
status: current
scope: branch
branch: vocscode/eremote-acces-p4
claim: "Every relay HTTP route must be declared in ROUTES in relay/src/routes.ts with an explicit auth class (public/enroll/device/host); the dispatcher authorizes before the handler runs, and anything not declared is a 404."
keywords: [relay, routing, auth, deny-by-default, rate limit]
sources:
  - type: commit
    ref: 6d489cc
  - type: file
    ref: tests/relay-routes.test.ts
  - type: file
    ref: docs/REMOTE-ACCESS.md
anchors:
  - file: relay/src/routes.ts
    symbol: ROUTES
  - file: relay/src/routes.ts
    symbol: handleHttp
  - file: relay/src/rate.ts
    symbol: FixedWindowLimiter
created_at: 2026-09-14T17:50:57.959Z
updated_at: 2026-09-15T01:04:23.949Z
updated_by: agent:mcp
evidence_count: 1
review_state: reviewed
reviewed_by: human
reviewed_at: 2026-09-15T01:04:23.948Z
---
## What is true

`relay/src/routes.ts` holds `ROUTES: Route[]` — each entry names `method`, `path` (exact, or a prefix when `prefix: true`), an `auth` of `public | enroll | device | host`, an optional rate rule, and a handler taking a `Call` that already carries the authenticated `DeviceRecord`. `handleHttp` matches (exact beats prefix, longest path wins), enforces the rate limit, authorizes, then runs the handler; unmatched paths are 404 and a known path with the wrong method is 405 + `Allow`. `authorizeSocket` does the same job for the two WebSocket upgrades, with `device=enrolling` authenticated by the enrollment secret.

The file has no Cloudflare globals, so the whole surface is unit-tested in plain Node (`tests/relay-routes.test.ts`). `relay/src/worker.ts` is only runtime glue: Durable Object, storage adapter, WebSocket hibernation, frame routing.

## Why

Before this, the surface was an `if (pathname === …)` chain where each branch had to remember its own check — and two real bugs shipped that way: `/devices` GET was unauthenticated and returned token hashes plus public keys, and the desktop's list/revoke calls never sent a device id so they could never authenticate.

## How to apply

- Adding a relay endpoint: add a `ROUTES` entry with an explicit auth class — the type will not let you omit it — and a test in `tests/relay-routes.test.ts` asserting the unauthenticated and wrong-role cases.
- Keep route paths free of user input (`:param` patterns are deliberately avoided); prefix routes read the trailing segment from `Call.rest` and validate it in core.
- Rate limits belong on the route (`rate: { bucket, limit, windowMs }`); the limiter is in-memory by design so it never becomes a storage write.

