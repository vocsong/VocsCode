# Storage Optimization, Worker-Thread SQLite, Session/Worktree Isolation, and Structured Diagnostics

Status: approved · 2026-12-30 · Tracking: [VocsCode · Issue 1022](https://github.com/vocsong/VocsCode/issues/1022)

As Vocs Code scales to hundreds of sessions, parallel worktrees, background bots, and multiple harnesses, four structural bottlenecks compound across diagnostics, main-process responsiveness, storage footprint, and session/worktree isolation. This spec records the settled architecture and 4-slice delivery plan.

## Measured Baseline (Issue 1022)

Captured on a 256-session desktop profile (~1.09 GB `<userData>`):

| Store / Directory | Measured Size | Key Observation |
| --- | ---: | --- |
| `runtime/` | 533.8 MB | Managed harness runtimes (21,035 files) |
| `sessions/*/transcript.jsonl` (raw) | 265.7 MB | 113,923 rows -> 43,880 unique IDs (125.7 MB) after last-write-wins dedup (52.7% / 140 MB duplicate streaming upserts) |
| `sessions/*/pi/` | 169.6 MB | Native Pi session logs duplicated alongside `transcript.jsonl`, kept indefinitely |
| `search.db` | 85.1 MB | FTS5 index over transcripts (indexes up to 50 KB per tool output) |
| `analytics-executions.jsonl` | 20.8 MB | Single JSONL file parsed completely into RAM at startup and rewritten on classifier bumps |
| `analytics.json` + caches + `sessions.json` | 22.0 MB | `sessions.json` (310 KB) rewritten whole-file on metadata flushes |
| `logs/main.log` | 0.6 MB | Single flat-text file capped at 2 MB x 2 (4 MB total) across all subsystems |

Inside the 125.7 MB deduplicated transcripts: `tool.output` accounts for 46.2 MB (36.7%), inline base64 `user.images` 23.4 MB (18.6%), `assistant.thinking` 22.6 MB (18.0%), `tool.input` + `tool.changes` + `tool.summary` 25.4 MB (20.2%), and `assistant.text` + `user.text` combined 2.0 MB (1.5%).

## Settled Decisions

1. **Delivery shape:** One architecture spec (`docs/specs/2026-12-30-storage-worker-isolation-diagnostics.md`), delivered as four ordered PRs targeting `develop`: (1) Structured diagnostics, (2) Worker-thread SQLite, (3) Storage optimization, (4) Session/worktree isolation.
2. **Log files:** Keep `logs/main.log` human-readable and `logs/incidents.jsonl` for 60s numeric rollups; add a dedicated structured diagnostics stream alongside them without breaking existing log contracts.
3. **Structured diagnostics sink & export:** Rotated, redacted NDJSON (`logs/diagnostics.jsonl`) as the sole structured sink (zero SQLite dependency for logs), plus a desktop-owner-only redacted **Export diagnostics** action using the native save dialog.
4. **SQLite worker topology (Slice 2):** One shared Node `worker_threads` worker owning `search.db`, `memory.db`, and Slice 3's `analytics-executions` SQLite store over typed async RPC, removing synchronous `DatabaseSync` calls from Electron's UI thread.
5. **SQLite worker contract (Slice 2):** Priority lanes (interactive search and memory writes ahead of background backfill), bounded auto-restart (up to 3x with backoff), graceful `available: false` degradation for `search.db`, fail-closed errors for `memory.db` writes, and a drained shutdown barrier on quit.
6. **Storage source of truth (Slice 3):** Hybrid — keep `transcript.jsonl` and `sessions.json` human-readable (add persisted `.idx` sidecars and idle compaction), and migrate `analytics-executions` into worker-owned WAL SQLite (`journal_mode=WAL`, `synchronous=NORMAL`, `busy_timeout=5000`) with backup/migration and JSONL fallback when `node:sqlite` is unavailable.
7. **Transcript bloat policy (Slice 3):** Lazy idle/archive compaction when file waste exceeds >2x live size or >1 MB, plus externalize tool outputs >256 KB into `sessions/<id>/blobs/` with an inline preview and lazy hydration. Also trim `search.db` tool-output indexing cap and tier/prune archived native harness logs (`sessions/*/pi/`) safely.
8. **Session/worktree concurrency (Slice 4):** Canonical `cwd` writer leases (concurrent Plan/read-only sessions allowed; a second active writer is gated with explicit override), isolated per-session runtime/temp directories (`TMPDIR`/`TEMP`/`TMP`), per-repo Git mutation mutex for shared `.git` writes, and rollback of newly created worktrees if session creation fails.
9. **Worktree & temp lifecycle (Slice 4):** Unified session + bot lifecycle manager: auto-clean per-session runtime/temp directories on session end/delete, auto-prune clean orphans after a grace window, and keep dirty orphans untouched for Leftovers (with 30-day Git restore points on drop) routed through junction/symlink-safe removal.
10. **Rollout & verification bar:** Ship each PR enabled by default on `develop` with safe forward migration and quarantine backup on corruption, verified by focused regression tests, affected Electron E2E, repeatable benchmarks (Slices 2–3), and required `develop` CI.

## Defaults

- **Structured diagnostics (`logs/diagnostics.jsonl`):** 4 MB per file x 4 files (`diagnostics.jsonl`, `.1`, `.2`, `.3`, 16 MB max, mode `0o600`), bounded in-memory queue (512 lines) with drop-counter logging, `debug` events gated by dev mode or `VOCS_CODE_DEBUG`.
- **Diagnostics bundle export:** Redacted JSON file saved only via native `showSaveDialog` (desktop owner only). Packages recent `diagnostics.jsonl`, `incidents.jsonl`, redacted tail of `main.log`, app/platform metadata, and top-level `<userData>` byte-size summary; never reads transcripts, prompts, settings, or secrets.
- **Slow IPC observability:** Emit structured `ipc.slow` events when any IPC handler takes >= 50 ms (`info` for 50–999 ms, `warn` for >= 1000 ms) and `ipc.error` on handler failures (channel + actor + redacted error only, never request payloads).
- **Zero new runtime dependencies:** All four slices use Node built-ins (`node:fs`, `node:worker_threads`, `node:sqlite`) and existing workspace dependencies only.

## Behaviour & Architecture by Slice

```mermaid
flowchart LR
  S1["Slice 1: Structured Diagnostics & Export"] --> S2["Slice 2: Shared SQLite Worker"]
  S2 --> S3["Slice 3: Hybrid Storage Optimization"]
  S1 --> S4["Slice 4: Session & Worktree Isolation"]
  S3 --> S4
```

- **Slice 1 (Structured diagnostics & export):** Adds `src/main/diagnostics.ts` (`DiagnosticsLogger`, `DiagnosticEvent`, `span`, `buildDiagnosticsBundle`, `exportDiagnosticsBundle`), wires boot/stall/IPC/storage timing events and graceful shutdown drain, adds owner-gated `app:exportDiagnostics` IPC and the **Export diagnostics** button in **Settings → About & doctor**, and documents operations in [`docs/OPERATIONS.md`](../OPERATIONS.md).
- **Slice 2 (Worker-thread SQLite):** Moves `SearchIndex` (`search.db`) and `MemoryStore` (`memory.db`) onto one shared `worker_threads` worker with priority lanes, bounded restart backoff, graceful search degradation, fail-closed memory writes, and shutdown drain barrier.
- **Slice 3 (Storage optimization):** Persists `.idx` sidecars for `transcript.jsonl`, runs idle/archive transcript compaction (>2x waste or >1 MB), externalizes >256 KB tool outputs to `sessions/<id>/blobs/` with inline previews and lazy hydration, migrates `analytics-executions` into worker-owned SQLite with backup and JSONL fallback, and caps `search.db` indexed tool output.
- **Slice 4 (Session/worktree isolation):** Adds canonical `cwd` writer leases (Plan/read-only concurrent; second writer gated with explicit override), per-repo Git mutation mutex, per-session temp/runtime directories with cleanup, failed-create worktree rollback, and unified session + bot orphan lifecycle management preserving dirty worktrees for Leftovers.

## Test Seams

- **Slice 1:** Plain-Node unit tests (`tests/diagnostics.test.ts`) proving NDJSON schema, rotation bounds, recursive `redactSecrets` scrubbing on strings and sensitive keys, bounded queue backpressure + drop counter logging, and redacted bundle contents (no secrets, prompts, or transcripts); lockstep desktop-owner verification (`tests/owner-gating-lockstep.test.ts`); shutdown ordering (`tests/shutdown.test.ts`); Doctor/Settings Electron E2E (`tests/e2e.doctor.test.ts`).
- **Slice 2:** Worker RPC unit tests covering priority ordering, restart backoff up to 3x, `search.db` `available: false` fallback, `memory.db` fail-closed write errors, shutdown drain, and a repeatable main-process event-loop stall benchmark.
- **Slice 3:** Migration, corruption quarantine, `.idx` invalidation, compaction threshold, blob externalization + lazy hydration, and JSONL fallback tests, plus a repeatable storage-footprint and startup-latency benchmark.
- **Slice 4:** Writer lease conflict/override tests, concurrent Git worktree mutex tests, failed-creation rollback tests, per-session temp cleanup, and orphan pruning vs. dirty-worktree Leftovers preservation tests.

## Slices

| ID | Depends on | Owns | Acceptance | Layers |
| --- | --- | --- | --- | --- |
| S1 | — | `src/main/diagnostics.ts`, main boot/diag/IPC/store/shutdown wiring, `app:exportDiagnostics`, Doctor UI, `docs/OPERATIONS.md` | Structured NDJSON sink, redaction, backpressure, owner-gated bundle export | L0/L1/L2 (Doctor E2E) |
| S2 | S1 | Shared `worker_threads` SQLite worker, `search.db` & `memory.db` RPC clients, shutdown barrier | Priority lanes, bounded restart, fail-closed memory, non-blocking search + benchmark | L0/L1/L2 + benchmark |
| S3 | S2 | `.idx` sidecars, idle/archive transcript compaction, `sessions/<id>/blobs/`, SQLite `analytics-executions` migration & fallback | Footprint reduction, crash-safe migration/quarantine, lazy blob hydration + benchmark | L0/L1/L2 + benchmark |
| S4 | S1, S3 | Canonical `cwd` writer leases, per-repo Git mutex, per-session temp dirs, unified session/bot worktree lifecycle | Writer isolation, failed-create rollback, clean orphan pruning, dirty Leftovers safety | L0/L1/L2 |

- [x] S1 Structured diagnostics stream, main-process instrumentation, and redacted export bundle.
- [x] S2 Shared worker-thread SQLite for `search.db` and `memory.db`.
- [x] S3 Hybrid storage optimization (`.idx` sidecars, transcript compaction, >256 KB blobs, SQLite `analytics-executions`).
- [x] S4 Session/worktree isolation, writer leases, per-session temp dirs, and unified orphan lifecycle.

## Out of Scope

- Replacing human-readable `logs/main.log` or numeric `logs/incidents.jsonl`.
- Moving `transcript.jsonl` or `sessions.json` source of truth into SQLite.
- Storing diagnostics logs in SQLite.
- Remote/agent export of diagnostics bundles or caller-supplied export paths.
- SessionManager internal decomposition tracked separately in issue 861.
- New runtime dependencies (compression, ORM, or logging libraries).
