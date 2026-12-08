---
id: gotcha/diagnostics-what-the-logs-can-tell-you
title: Diagnostics: what the logs can tell you
kind: gotcha
status: current
scope: repo
confidence: medium
claim: Every main-process line and every renderer failure lands in one log file whose session-prefixed lines and named stall/corruption warnings make most bug reports answerable by grep.
keywords: [logging, main.log, log levels, VOCS_CODE_USER_DATA, VOCS_CODE_DEBUG, VOCS_CODE_WEB, corruption quarantine, stalls]
sources:
  - type: file
    ref: docs/OPERATIONS.md
    note: "log paths, levels, greppable warnings, store quarantine, environment variables"
anchors:
  - file: docs/OPERATIONS.md
related:
  - Secrets live in the OS keychain and nowhere else
  - Performance boundaries and known remaining costs
  - End-to-end suites ship with the change
created_at: 2026-09-14T11:39:57.864Z
updated_at: 2026-09-14T12:32:41.522Z
updated_by: job:bootstrap
review_state: reviewed
reviewed_by: human
reviewed_at: 2026-09-14T12:32:41.521Z
---
Logs are written both to the console and to `<userData>/logs/main.log` (2 MB, one rotated file behind it). The first lines of each run name the version, the user-data directory and the log path itself, so a report can quote them. Levels are meaningful: `ERROR` broke a feature or the app, `WARN` is a recoverable failure or suspicious state, `INFO` is the timeline (sessions created and deleted, harnesses started and stopped, turns, approvals, terminals), and `DEBUG` is kept only in development or with `VOCS_CODE_DEBUG=1`. Renderer errors, uncaught exceptions, unhandled rejections and the renderer's own `console.error`/`console.warn` output reach the same file in *every* build, not just development.

Session lines are prefixed with the session id, so one session's whole history is one grep: starting a harness, how long it took to come up, `turn completed in … $cost`, approval requested and its allow/deny outcome, harness stopped, fatal error, permission mode change, session deleted.

When the window stops responding, the lines to look for are `main event loop stalled <n>ms` (the main process blocked — which is the same thing as a window dispatching no clicks), `renderer longtask|input-delay|loop-lag`, `slow ipc <channel>`, and Chromium's own `the window became unresponsive` / `renderer process gone`. When a feature misbehaves, look for `ipc <channel> failed`, `<harness> failed to start after <n>ms` plus the `spawning <harness>: <path>` line above it, timeout warnings from git or the GitHub CLI, and `is not valid JSON` / `skipped <n> unparsable line(s)`.

Corruption is never silent: an unreadable store or terminal snapshot is copied to `<file>.corrupt-<timestamp>` and a warning names both paths. The environment variables that matter operationally are `VOCS_CODE_USER_DATA` (isolate settings, sessions and keychain entries), `VOCS_CODE_DEBUG` (keep debug lines in a packaged build) and `VOCS_CODE_WEB` (serve the built renderer to a local browser); none are required to run the app.

