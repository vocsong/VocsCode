---
id: architecture/one-normalized-event-stream-across-every-harness
title: One normalized event stream across every harness
kind: architecture
status: current
scope: repo
confidence: medium
claim: "All seven harness adapters translate their native protocols into a single normalized SessionEvent stream, and keeping that shape is the invariant the rest of the app is built on."
keywords: [SessionEvent, harness adapter, normalization, architecture, session-manager, protocol translation]
sources:
  - type: file
    ref: AGENTS.md
    note: states the normalized SessionEvent stream invariant across seven adapters
  - type: file
    ref: docs/ARCHITECTURE.md
    note: source layout and per-adapter responsibilities
anchors:
  - file: src/main/harness/claude.ts
  - file: src/main/harness/codex-app-server.ts
  - file: src/main/harness/acp.ts
  - file: src/main/session-manager.ts
  - file: src/shared/types.ts
    symbol: SessionEvent
related:
  - Permission modes are per session and enforced at dispatch
  - Sessions are the unit of work
created_at: 2026-09-14T11:39:57.748Z
updated_at: 2026-09-14T12:32:41.476Z
updated_by: job:bootstrap
review_state: reviewed
reviewed_by: human
reviewed_at: 2026-09-14T12:32:41.475Z
---
Vocs Code supports Claude (Agent SDK), Codex app-server, Codex exec SDK, Cursor, Pi, ACP agents and a built-in native loop. Each one speaks a different protocol: an SDK `query()` stream with `canUseTool` callbacks, a JSON-RPC app-server with thread/turn/item notifications and approval requests, an RPC mode with bundled extensions, an stdio Agent Client Protocol session with `session/request_permission`, or the provider-neutral native loop's own tools.

The architectural rule is that every adapter emits the *same* normalized `SessionEvent` stream. Everything downstream — the session manager (sessions, transcripts, approvals, goals, worktrees), the renderer store, the transcript and diff views — consumes that stream and never branches on which agent is running. That is what makes "pick your agent per session, get the same interface" true rather than aspirational, and it is why the UI promises (steering a running turn, queued messages, cost/context tracking, resume) hold for every harness instead of just the first one.

Practical consequence for anyone extending the app: adding a harness means writing an adapter and mapping its events, capabilities and errors into the existing vocabulary — not adding conditionals to the renderer or session layer. Capability gaps (a harness with no approval channel, a different model catalog, MCP delivered by inheritance rather than injection) are expressed as adapter behavior and documented in the harness matrix, never as silent divergence.

