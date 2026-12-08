---
id: concept/sessions-are-the-unit-of-work
title: Sessions are the unit of work
kind: concept
status: current
scope: repo
confidence: medium
claim: "Everything a user does happens inside a session, which owns its own git worktree, transcript, permission mode, terminal tabs and turn queue — and survives a restart."
keywords: [session, worktree, transcript, resume, steer, goal, terminal, durability, diff review]
sources:
  - type: file
    ref: README.md
    note: "threads by project, isolated worktrees, diff review, steer/queue, /goal, resume"
  - type: file
    ref: AGENTS.md
    note: session lifecycle and persistence testing requirements
  - type: file
    ref: docs/PERFORMANCE-AUDIT.md
    note: session metadata coalescing and transcript overlay fixes
anchors:
  - file: src/main/session-manager.ts
  - file: src/main/store.ts
  - file: src/main/terminal.ts
related:
  - Permission modes are per session and enforced at dispatch
  - Performance boundaries and known remaining costs
  - One normalized event stream across every harness
created_at: 2026-09-14T11:39:57.776Z
updated_at: 2026-09-14T12:32:41.483Z
updated_by: job:bootstrap
review_state: reviewed
reviewed_by: human
reviewed_at: 2026-09-14T12:32:41.482Z
---
The session is the central product object. Threads are grouped by project, and each session gets an isolated git worktree so two agents can work in the same repository without fighting over the working tree. Around that core sit the features users actually notice:

- **Diff review** with per-file revert and commit, so agent output is inspected and lands deliberately.
- **Turn control** — steer a running turn, or queue the next message instead of interrupting.
- **`/goal`** with an iteration guard, for work that should keep going but not forever.
- **Live model and effort switching**, cost and context tracking.
- **A real terminal** in the side panel, with PTY tabs mirrored by a headless xterm for snapshots and restore.
- **Resume after restart**, whatever agent was used, plus notifications when a turn needs the user.

Because the session owns durability, it is also where the sharp edges live. Session lifecycle behavior is tested with a scripted/fake adapter wired to the real session manager and store — streaming, stop/error, teardown and restart — rather than mocked at the manager boundary. Persistence changes must include failure injection and recovery after a failed write, and session metadata writes coalesce bursts into a single durable snapshot with one follow-up during an in-flight write. Transcript durability has similar rules: shared concurrent reads, responses discarded after deletion, and overlay matching that does not degrade quadratically as history grows.

