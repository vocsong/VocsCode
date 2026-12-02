---
id: architecture/a-fork-of-a-worktree-session-owns-its-own-worktree
title: A fork of a worktree session owns a worktree of its own
kind: architecture
status: current
scope: repo
claim: "Forking a session that runs in an app-managed worktree creates a new worktree and branch from the source checkout's HEAD (or its kept branch when the folder is already gone), so the fork's directory survives the source being archived with its worktree removed."
keywords: [fork worktree, createForkWorktree, worktreeBranch, provider resume, pendingForkContext, archive worktree]
labels: [fork, worktree, session-lifecycle, git]
sources:
  - type: file
    ref: src/main/session-manager.ts
  - type: file
    ref: src/main/git.ts
  - type: file
    ref: src/main/fork-context.ts
  - type: file
    ref: tests/session-worktree-isolation.test.ts
  - type: file
    ref: tests/e2e.terminal.test.ts
    note: "HARNESS_E2E=1 fork flow, no key"
anchors:
  - file: src/main/session-manager.ts
    symbol: fork
  - file: src/main/git.ts
    symbol: createForkWorktree
  - file: tests/session-worktree-isolation.test.ts
  - file: tests/e2e.terminal.test.ts
created_at: 2026-09-26T09:19:05.728Z
updated_at: 2026-09-26T09:19:05.728Z
updated_by: agent:mcp
---
## Claim

`SessionManager.fork()` asks `createForkWorktree()` for a fresh worktree whenever the source carries `worktreeBranch`, and the fork's `cwd` / `worktreeBranch` point at it (`vocscode/<slug>`, branched from the source checkout's HEAD). A fork never shares the source's directory, and one that cannot get a worktree claims none (`worktreeBranch: undefined`) — a claimed worktree is one archiving may remove.

## Why

The old fork shared the source's directory, and the cross-harness path copied `src.worktreeBranch` onto the fork. `setArchived(id, true, true)` removes `meta.cwd` for any session with a `worktreeBranch`, so archiving the source deleted the folder the fork was running in — and archiving the cross-harness fork deleted the source's worktree. A session must own the directory its `cwd` names (`concept/sessions-are-the-unit-of-work`).

## Consequences

- The branch starts at the source checkout's HEAD (`git worktree add -b … <HEAD>`), so committed work carries over and uncommitted changes stay in the source worktree. The transcript's info row names the new branch.
- A provider session id belongs to the directory it ran in (the Claude SDK resolves sessions by cwd), so a same-harness Claude fork that moved cannot use `forkOnResume`: it drops `harnessRef` and is handed the conversation as text (`pendingForkContext`, rendered by `renderForkContext`, whose same-harness header is "Handoff from a previous session"). Native still copies history, which is cwd-independent.
- A failed creation falls back to sharing the source directory with a warning; it never fails the fork. That fallback keeps the old archive risk, so it is a fallback, not a mode.
- The `ForkInto` toast reads the returned `SessionMeta`, so "on a new worktree" appears only when `cwd` actually moved.

## How to apply

- Never set `worktreeBranch` on a session whose `cwd` it does not own; the archive/delete paths trust it and will remove that directory.
- When adding a harness whose resume id is bound to its working directory, extend the `lostResume` rule in `fork()` so a relocated same-harness fork is handed the transcript instead of resuming in a directory that never held the session.
