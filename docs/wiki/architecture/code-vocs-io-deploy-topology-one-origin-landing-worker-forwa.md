---
id: architecture/code-vocs-io-deploy-topology-one-origin-landing-worker-forwa
title: "code.vocs.io deploy topology: one origin, landing Worker forwards to the relay"
kind: architecture
status: current
scope: branch
branch: vocscode/eremote-acces-p4
claim: "code.vocs.io is served by the vocs.io repo's vocs-code Worker (landing assets plus forwarding), which routes /app, /v1 and /ws to the Vocs-Code repo's vocs-relay Worker through a service binding; the relay is deployed manually with wrangler."
keywords: [relay, deploy, cloudflare, service binding, code.vocs.io, origin]
sources:
  - type: commit
    ref: 68c46b4
  - type: url
    ref: https://github.com/vocsong/vocs.io/pull/18
  - type: url
    ref: https://vocs-relay.vocs.workers.dev/app/
anchors:
  - file: relay/wrangler.jsonc
  - file: relay/src/worker.ts
  - file: relay/public/app/index.html
created_at: 2026-09-14T19:40:28.976Z
updated_at: 2026-09-15T01:04:18.070Z
updated_by: agent:mcp
evidence_count: 1
review_state: reviewed
reviewed_by: human
reviewed_at: 2026-09-15T01:04:18.068Z
---
## What is true

Two Workers, one origin:

- `vocs-code` (repo vocs.io, `code/wrangler.jsonc`) owns the `code.vocs.io` custom domain and serves the Astro landing page from assets. It has a `main` (`code/worker/index.ts`) and `assets.run_worker_first: ["/app", "/app/*", "/v1/*", "/ws/*"]`, so only those paths invoke the Worker and everything else stays free static assets.
- `vocs-relay` (repo Vocs-Code, `relay/wrangler.jsonc`) serves the web client at `/app`, the REST API at `/v1` (definitely the DO behind `/pair/*`, `/devices`, `/mirror/*`) and WebSockets at `/ws`. It is bound into `vocs-code` as `env.RELAY` (`services: [{ binding: "RELAY", service: "vocs-relay", remote: true }]`; `remote` makes `wrangler dev` reach the deployed relay).

Why not two hosts: a Cloudflare custom domain binds the whole hostname to one Worker, and path routes to a second Worker on the same host depend on route precedence. Forwarding through a service binding keeps one origin, one cookie scope, no CORS, and no second DNS record.

Deploys: the landing deploys from the vocs.io repo (`npm run deploy:code`, or the GitHub Workers Builds flow); the relay deploys manually from the Vocs-Code repo — `cd relay && npx wrangler deploy`, and `wrangler secret put ENROLL_TOKEN` on first setup (the secret file is kept outside the repos). There is no CI workflow that deploys the relay, so a merged relay change is not live until someone deploys it.

## How to apply

- Adding a new public path served by the relay (e.g. the login routes `/login`, `/auth/*`, `/logout`): add it to `run_worker_first` in `code/wrangler.jsonc` and keep the relay's own route table (deny-by-default) as the authority on auth.
- The desktop's Settings → Remote access "Relay URL" is the origin only (`https://code.vocs.io` or `https://vocs-relay.vocs.workers.dev`); the host appends `/v1/...` and `/ws/...` itself.
- Keep the relay's `workers.dev` origin enabled while debugging; it can be turned off once the landing origin is the only path in use.

