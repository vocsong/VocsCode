---
id: flow/gitnexus-refreshes-passively-at-lifecycle-checkpoints
title: GitNexus refreshes passively at lifecycle checkpoints
kind: flow
status: current
scope: repo
claim: "Once a repo has an explicit GitNexus index, Vocs Code refreshes it in the background at session, commit, PR, and merge checkpoints without blocking the triggering action or rewriting project instruction files."
keywords: [GitNexus, passive indexing, re-index, session start, pull request, merge, lifecycle hook]
labels: [gitnexus, mcp, session-lifecycle]
sources:
  - type: commit
    ref: 8e8176afe6c5da66179dc03144123b11ddee0b72
    note: "Introduces the index queue, lifecycle hooks, tests and documentation."
  - type: url
    ref: https://github.com/vocsong/VocsCode/pull/367
    note: Merged feature PR.
  - type: file
    ref: docs/MCP.md
    note: Built-in GitNexus indexing rules.
anchors:
  - file: src/main/mcp/indexer.ts
    symbol: GitnexusIndexer
  - file: src/main/handlers.ts
    symbol: createHandlerRegistry
  - file: src/main/index.ts
    symbol: main
created_at: 2026-09-16T14:55:49.998Z
updated_at: 2026-09-16T14:55:49.998Z
updated_by: agent:mcp
---
Built-in GitNexus freshness is owned by a serialized app-level queue. Creating or forking a session, a successful Changes-panel commit, opening or merging a PR, and PR/merge status transitions detected after an agent runs `gh` all schedule a best-effort refresh. Runs for different repos are serialized because GitNexus writes one global registry, duplicate queued hooks for a checkout are coalesced, and failures are logged rather than failing the lifecycle action.

Passive jobs run `gitnexus analyze --skip-agents-md`, so they cannot rewrite `AGENTS.md` or `CLAUDE.md`. They respect the app-wide and per-repo built-in switches and only refresh an index already present in GitNexus's registry. First-time indexing remains an explicit MCP-tab action, as does a manual retry.
