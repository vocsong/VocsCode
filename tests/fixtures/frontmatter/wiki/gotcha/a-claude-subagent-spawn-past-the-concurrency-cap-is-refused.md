---
id: gotcha/a-claude-subagent-spawn-past-the-concurrency-cap-is-refused
title: A Claude subagent spawn past the concurrency cap is refused outright and leaves no trace but the tool result
kind: gotcha
status: current
scope: repo
claim: "Claude Code runs at most `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` subagents at once (its own default is 20) and refuses any spawn past it in milliseconds — the spawning `Agent` call returns `Concurrent subagent limit reached. You can run 20 subagents at once. Do not retry.` and the refused run produces no child message, no `task_started`, and no `task_notification`, so the spawning tool call's result text is the only account of it that ever exists."
keywords: [CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, Concurrent subagent limit reached, concurrency cap, refused spawn, onCallResult, task_notification, zero turns]
labels: [claude-harness, subagents, sdk-options]
sources:
  - type: file
    ref: src/main/harness/claude.ts
    note: "MAX_CONCURRENT_SUBAGENTS, set after the scrub"
  - type: file
    ref: src/main/harness/claude-subagents.ts
    note: "onCallResult carrying the result text; clipError"
  - type: file
    ref: tests/claude-subagent-cap.test.ts
    note: the cap and its survival of the scrub
  - type: file
    ref: tests/claude-subagents.test.ts
    note: a refused spawn records its reason
  - type: transcript
    ref: "session 2026-09-16: 30 subagents on opencode-go/deepseek-v4.1-flash, 20 ran, 10 refused in 3-22ms with 0 turns"
  - type: url
    ref: https://github.com/vocsong/VocsCode/pull/357
anchors:
  - file: src/main/harness/claude.ts
    symbol: MAX_CONCURRENT_SUBAGENTS
  - file: src/main/harness/claude-subagents.ts
    symbol: clipError
created_at: 2026-09-15T19:08:15.707Z
updated_at: 2026-09-15T19:08:15.707Z
updated_by: agent:mcp
---
## What is true

A spawn past the cap never becomes a task. It is refused at the call, and the refusal is structural,
not an error the child reports: there is no child message on the nested stream, no `task_started`, no
`task_progress` and no `task_notification`. The only record anywhere is the result of the spawning
`Agent`/`Task` tool call, which comes back `is_error: true` carrying the refusal text.

That matters twice over for anyone reading run records:

- **A refused run has no transcript and no turns.** Zero turns, zero tool uses, zero cost — not
  because the numbers were lost, but because nothing ran. A panel row reading `error · 0 turns` is
  the honest shape of a refusal; do not go looking for a missing transcript.
- **The reason lives in one place.** Because there is no task lifecycle to read it from, an adapter
  that keeps only the `is_error` boolean records an `error` with no why, and the panel's detail
  callout has nothing to render. `onCallResult(toolUseId, isError, output)` therefore carries the
  result text through to the run's `end` record and its completion event. pi already recorded its
  reason this way (`settleRun(run, 'error', error.message)`); the Claude path did not until #357.

## The number the app uses

Claude Code's default of 20 is a single terminal's number. A session here fans out deliberately — a
review spread across thirty areas — so `src/main/harness/claude.ts` names the cap itself via
`MAX_CONCURRENT_SUBAGENTS = 32`, pinned by a test because it is a product choice rather than a
derived one. Each concurrent run is its own conversation, so cost is the real brake, not this
number.

Set it **after** the adapter's `CLAUDE_CODE_*` scrub, like the subagent model variables — a value
merged before the scrub is deleted on the way to the child, and the CLI then silently applies its
own default. See
[[gotcha/a-claude-subagent-s-model-comes-from-its-definition-not-the]].

## Where it lives

- `src/main/harness/claude.ts` — `MAX_CONCURRENT_SUBAGENTS`, set after the scrub; the tool-result
  handler passes the result text to `onCallResult`.
- `src/main/harness/claude-subagents.ts` — `clipError()` and `finish()`, which bound that text
  (2 000 chars) before storing it, since the panel renders it inline.
- `tests/claude-subagent-cap.test.ts`, `tests/claude-subagents.test.ts` — the cap and its survival
  of the scrub; a refused spawn recording its reason and inventing no transcript or turn.
- Related: [[gotcha/claude-s-subagent-transcript-only-exists-because-the-adapter]].
