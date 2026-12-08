---
id: decision/mcp-two-scopes-one-effective-set-per-session
title: "MCP: two scopes, one effective set per session"
kind: decision
status: current
scope: repo
confidence: medium
claim: "MCP servers are configured once — globally on a sidebar page or per repo in <cwd>/.mcp.json — and each session's effective set is injected into every harness that can accept servers."
keywords: [MCP, global servers, repo servers, .mcp.json, effective set, GitNexus, scope proxy, injection, Cursor import/export]
sources:
  - type: file
    ref: docs/MCP.md
    note: "scope decision, effective set, per-harness injection, GitNexus built-in server, P1/P2 scope"
  - type: file
    ref: README.md
    note: user-facing description of MCP configuration and GitNexus
anchors:
  - file: src/shared/types.ts
  - file: src/main/settings.ts
  - file: src/main/mcp/index.ts
related:
  - Secrets live in the OS keychain and nowhere else
  - "Four memory layers, and Layer 2 is the project wiki"
created_at: 2026-09-14T11:39:57.790Z
updated_at: 2026-09-14T12:32:41.504Z
updated_by: job:bootstrap
review_state: reviewed
reviewed_by: human
reviewed_at: 2026-09-14T12:32:41.503Z
---
The problem MCP support solves is duplication: without it, a user maintains the same server by hand in `~/.claude.json`, `~/.codex/config.toml`, `~/.cursor/mcp.json` and whatever each ACP agent expects. Vocs Code mirrors how the harnesses themselves think about scope:

- **Global** servers (a GitHub server, docs search, a browser) are managed on the sidebar "MCP" page beside Skills.
- **Repo** servers (a project's database, issue tracker, local dev server) live in `<cwd>/.mcp.json` so teammates get them, and are managed from a right-panel tab on any session in that repo.

Both surfaces read and write one data model. Per session the effective set is the union of enabled global servers *for that repo* and enabled repo servers *for that repo*. Enablement is per-user, per-project state in the app's own settings, so a teammate's committed `.mcp.json` never switches a server on for you until you say so.

Injection is per harness: `options.mcpServers` for Claude, `config.mcp_servers` for both Codex adapters, `session/new.mcpServers` for ACP agents, and the bundled bridge extension for Pi; Cursor only gets import/export because it reads its own store. "Test connection" runs the app's own MCP client rather than trusting configuration.

GitNexus is the built-in exception worth knowing about: on by default in every repo, scoped strictly to that repo's index, served by one shared process behind a per-session scope proxy — and a same-named entry in Codex's own config is switched off for the session so the shared server is the only one that runs. Remaining scope (native loop client mode, live status, write-back to harness stores) is tracked as P1/P2.

