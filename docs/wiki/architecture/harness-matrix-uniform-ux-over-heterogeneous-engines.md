---
id: architecture/harness-matrix-uniform-ux-over-heterogeneous-engines
title: Harness matrix: uniform UX over heterogeneous engines
kind: architecture
status: current
scope: repo
confidence: medium
claim: "Each agent is an adapter with genuinely different engines, approval channels, model catalogs and MCP wiring, so capability differences must be represented honestly instead of being flattened away."
keywords: [harness, capability matrix, Claude, Codex, Cursor, Pi, ACP, native loop, model catalog]
sources:
  - type: file
    ref: docs/ARCHITECTURE.md
    note: "harness matrix table with engine, approvals, models and MCP columns"
  - type: file
    ref: README.md
    note: per-session agent choice as the headline product promise
anchors:
  - file: src/main/harness/claude.ts
  - file: src/main/harness/codex-exec.ts
  - file: src/main/harness/cursor.ts
  - file: src/main/harness/pi.ts
  - file: src/main/harness/native/
related:
  - One normalized event stream across every harness
  - Permission modes are per session and enforced at dispatch
created_at: 2026-09-14T11:39:57.756Z
updated_at: 2026-09-14T12:32:41.469Z
updated_by: job:bootstrap
review_state: reviewed
reviewed_by: human
reviewed_at: 2026-09-14T12:32:41.467Z
---
The product promise — "one desktop app for every coding agent" — sits on top of engines that disagree about almost everything. Knowing where the seams are prevents both accidental breakage and false expectations:

- **Claude Agent SDK** runs the Claude Code loop with hooks, checkpoints and interactive `canUseTool` approvals; models come from Claude's catalog plus any Anthropic-format endpoint; MCP is injected via `options.mcpServers`.
- **Codex app-server** is the same JSON-RPC engine the Codex desktop app uses: interactive command and file-change approvals, steer, interrupt; enabled OpenAI-wire providers are registered per session as `model_providers` entries using the Responses API; MCP goes into `config.mcp_servers`.
- **Codex exec SDK** has no approvals at all — sandbox mode is the boundary — and Codex declines MCP tool calls under that adapter's `approvalPolicy: never`.
- **Cursor** has no approval channel either; its sandbox plus Plan-mode read-only tool allowlist is the boundary, and MCP is inherited from Cursor's own `mcp.json` (import/export only).
- **Pi** runs `pi --mode rpc` with bundled approvals and MCP-bridge extensions.
- **ACP agents** (DeepSeek Harness and friends) negotiate approvals over `session/request_permission` and receive servers in `session/new.mcpServers`.
- **The native loop** uses its own bash/read/write/edit/glob/grep tools and speaks to Anthropic or any OpenAI-compatible endpoint; it runs the MCP client itself once that mode lands.

Two design consequences follow. First, features must be described per harness rather than assumed: an operation an agent cannot gate is bounded by a sandbox, not by a prompt. Second, the harness list is referenced in more than one place (including agent-facing config), so it must stay consistent everywhere when it changes.

