---
id: convention/remote-access-view-only-partition-and-the-audit-trail
title: Remote access: view-only partition and the audit trail
kind: convention
status: current
scope: branch
branch: vocscode/eremote-acces-p4
claim: "Every channel in REMOTE_CHANNELS must be classified as read or write so view-only mode can refuse writes at dispatch, and every remote policy/refusal event must land in the persisted audit trail."
keywords: [remote access, view-only, audit, REMOTE_CHANNELS, relay]
sources:
  - type: file
    ref: docs/REMOTE-ACCESS.md
  - type: commit
    ref: a651ffb
  - type: file
    ref: tests/remote-e2e.test.ts
anchors:
  - file: src/main/remote/host.ts
    symbol: REMOTE_READ_CHANNELS
  - file: src/main/remote/audit.ts
    symbol: RemoteAudit
  - file: relay/src/page.ts
    symbol: applyPolicy
created_at: 2026-09-14T15:17:56.384Z
updated_at: 2026-09-15T01:04:23.965Z
updated_by: agent:mcp
evidence_count: 1
review_state: reviewed
reviewed_by: human
reviewed_at: 2026-09-15T01:04:23.963Z
---
## What is true

`src/main/remote/host.ts` defines three sets: `REMOTE_CHANNELS` (what a paired browser may invoke), `REMOTE_READ_CHANNELS` and `REMOTE_WRITE_CHANNELS`. `tests/remote-e2e.test.ts` asserts read ∪ write == `REMOTE_CHANNELS` and that the halves are disjoint. When the desktop's view-only policy (`settings.remote.viewOnly`, read live via `RemoteHost`'s `viewOnly` dep) is on, any channel not in the read set is refused before the handler registry runs, recorded as `view-only-blocked`, and answered with `remote access is in view-only mode`.

Pairing start/request/approve/deny, enable/disable, device revoke, client connect/disconnect, handshake failure, channel refusal and view-only blocks are appended to `userData/remote-audit.jsonl` by `src/main/remote/audit.ts` (bounded at 200 entries / 256 KB, best-effort writes) and surfaced newest-first in Settings → Remote access via `remote:get`.

## Why

Remote access turns the desktop into an internet-facing control plane. View-only mode is only trustworthy if it cannot be bypassed by adding a new write channel, so classification is enforced structurally rather than per-handler. The audit trail is the only record of who paired, connected or was refused, and it must survive a restart.

## How to apply

- Adding a remote channel: put it in exactly one of `REMOTE_READ_CHANNELS` / `REMOTE_WRITE_CHANNELS`; the partition test fails otherwise. Write controls also need explicit hiding in the web client (`relay/src/page.ts` `applyPolicy`).
- Adding a remote security event (new refusal, policy change, auth failure): call `deps.audit?.record(...)` with a `RemoteAuditAction` and extend the union in `src/shared/types.ts`.
- Policy changes must push: `remote:enable`/`disable`/`setViewOnly` push `settingsChanged` for the desktop renderer, and `broadcastPolicy` pushes `push:remotePolicy` to paired browsers.

