---
id: decision/permission-modes-are-per-session-and-enforced-at-dispatch
title: Permission modes are per session and enforced at dispatch
kind: decision
status: current
scope: repo
confidence: medium
claim: "Permission mode is chosen once per session and every harness respects the same ladder — Ask, Accept edits, Plan, Auto, Full access — with dangerous commands always asking first."
keywords: [permissions, approval, Ask, Accept edits, Plan, Auto, Full access, sandbox, deny by dispatch, security boundary]
sources:
  - type: file
    ref: README.md
    note: permission modes listed as a per-session choice every harness respects
  - type: file
    ref: AGENTS.md
    note: "permission changes tested through dispatch; force-push gate below Full access"
  - type: file
    ref: docs/ARCHITECTURE.md
    note: approvals column per harness in the harness matrix
anchors:
  - file: src/shared/types.ts
    symbol: ApprovalKind
  - file: src/main/session-manager.ts
related:
  - One normalized event stream across every harness
  - Secrets live in the OS keychain and nowhere else
created_at: 2026-09-14T11:39:57.767Z
updated_at: 2026-09-14T12:32:41.511Z
updated_by: job:bootstrap
review_state: reviewed
reviewed_by: human
reviewed_at: 2026-09-14T12:32:41.509Z
---
Rather than exposing each agent's own approval vocabulary, Vocs Code defines one permission ladder and requires every adapter to honor it the same way. The user picks the mode per session; the agent's native mechanism is then configured or driven to match — `canUseTool` for Claude, command and file-change request handling for Codex app-server, `session/request_permission` for ACP agents, the bundled approvals extension for Pi.

Some harnesses have no interactive approval channel at all (Cursor, Codex exec SDK). There the mode is expressed as the boundary itself: a sandbox plus a read-only Plan-mode tool allowlist. That is a deliberate design choice — the guarantee is "this cannot run", not "we asked".

Because permissions are a security boundary, they carry a stricter testing rule than ordinary features: permission changes are verified by *dispatch*, proving that denied operations never execute. Coverage explicitly includes dangerous commands, paths outside the workspace, and symlink/junction escapes, and the permission gate still prompts for force-push below Full access even on branches an agent created.

The practical rule for changing anything here: never move enforcement into the UI or into an adapter's local check alone. If a decision can be made in one shared place, a single test can prove it for every harness; if it is spread across adapters, the proof has to be repeated seven times and will rot.

