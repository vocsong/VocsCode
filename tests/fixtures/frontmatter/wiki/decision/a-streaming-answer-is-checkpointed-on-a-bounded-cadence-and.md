---
id: decision/a-streaming-answer-is-checkpointed-on-a-bounded-cadence-and
title: A streaming answer is checkpointed on a bounded cadence and settled when its run ends
kind: decision
status: current
scope: repo
claim: "SessionManager appends a copy of a still-streaming assistant item to the transcript at most every 2s and only after 25% growth, saves it as final (streaming: false) on stop/harness exit/fatal error, and transcript() settles any persisted streaming row that no live run owns."
keywords: [checkpoint, streaming, flushLive, liveItems, crash recovery, write amplification, STREAM_CHECKPOINT_MS, STREAM_CHECKPOINT_GROWTH]
labels: [transcript, persistence, session-lifecycle]
sources:
  - type: url
    ref: https://github.com/vocsong/VocsCode/issues/406
  - type: url
    ref: https://github.com/vocsong/VocsCode/pull/408
  - type: file
    ref: tests/stream-checkpoint.test.ts
anchors:
  - file: src/main/session-manager.ts
    symbol: checkpointStream
  - file: src/main/session-manager.ts
    symbol: flushLive
  - file: tests/stream-checkpoint.test.ts
created_at: 2026-09-24T12:52:26.793Z
updated_at: 2026-09-24T12:52:26.793Z
updated_by: agent:mcp
---
## What is true
Streaming assistant text lives in `ActiveSession.liveItems`. The transcript file is append-only JSONL, and `SessionStore.readTranscript` collapses rows by id (last row wins, first row sets the position). So persisting a partial answer means appending a whole copy of it.

- **Checkpoint cadence** (`checkpointStream`): a streaming answer is appended at most every `STREAM_CHECKPOINT_MS` (2s), and only once `text + thinking` has grown by `STREAM_CHECKPOINT_GROWTH` (25%) of the last copy. The geometric growth bounds the total bytes written to under (1 + 1/0.25) = 5× the final size, however long it streams. A shared per-session timer picks up an item that grew but was written too recently, so a stream that goes quiet is still saved. A crash loses at most the last interval or the last fifth of the text.
- **Settle on terminal paths**: `flushLive(…, settle=true)` runs on `stop()` (and so on app quit via `stopAll`), on the harness `stopped` status and on a fatal error. It writes the streaming item with `streaming: false` and pushes that upsert to the renderer. The `idle` flush still skips streaming items.
- **Settle on read**: `SessionManager.transcript()` maps any persisted `streaming: true` assistant row that is not in the live map to `streaming: false`. Only a live run can still be streaming.

## Why
Before #406 a streaming item was never written until the harness settled it, so a crash, stop or harness death mid-response lost the whole partial answer. Writing every delta would multiply transcript writes; the time + geometric-growth rule is the bound chosen instead.

## How to apply
- Don't write streaming items on every delta, and don't drop the settle-on-read step. Checkpoints are deliberately written with `streaming: true`.
- Test fixtures that build `ActiveSession` by hand may omit `checkpoints`/`checkpointTimer`, so the code uses `??=` / `?.` on them (the same precedent as `toolModels`).
- Tests that restart a store under fake timers must switch to real timers before teardown. On Windows, two stores writing `sessions.json` retry the rename on a `setTimeout` (`util/fs.ts`), which never fires under faked timers.
