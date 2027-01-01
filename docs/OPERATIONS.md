# Operations

## Logs

The main process log is `<userData>/logs/main.log` (implementation: `src/main/log.ts`):

| Platform | Path |
| --- | --- |
| Windows | `%APPDATA%\Vocs Code\logs\main.log` |
| macOS | `~/Library/Application Support/Vocs Code/logs/main.log` |
| Linux | `~/.config/Vocs Code/logs/main.log` |

Levels: `ERROR` is something that broke a feature or the app (a harness that failed to start, a renderer crash, a fatal harness error). `WARN` is a recoverable failure or a suspicious state (a corrupt store quarantined, a failed IPC call, a timed-out `git`, a key that could not be decrypted). `INFO` is the timeline of what happened (sessions created and deleted, harnesses started and stopped, turns, approvals, terminals). `DEBUG` is detail such as harness stderr, resolved MCP servers, non-zero `git` probes and settings keys.

Never log keys. The redaction filter is a safety net for harness stderr and error messages that echo a request, not a licence to log keys.

### Structured diagnostics and bundle export

Alongside `main.log` and the 60-second numeric rollups in `<userData>/logs/incidents.jsonl`, the main process writes a structured NDJSON diagnostics stream to `<userData>/logs/diagnostics.jsonl` (implementation: `src/main/diagnostics.ts`):

- **Rotation & permissions:** rotates at 4 MB across 4 files (`diagnostics.jsonl` and `.1` through `.3`, 16 MB total cap, file mode `0o600`). Writes run on a serialized async queue with a bounded in-memory buffer; if a burst overflows the queue, excess events are dropped and a `diagnostics.dropped` warning event records the drop count.
- **Schema:** one JSON object per line with `ts`, `run`, `level` (`debug|info|warn|error`), `subsystem` (`boot|ipc|sqlite|storage|session|worktree|harness|host|renderer`), `event`, optional correlation/timing fields (`sessionId`, `turnId`, `jobId`, `traceId`, `durationMs`, `ok`), and flat scalar `meta`. `debug` events are emitted only in development builds or when `VOCS_CODE_DEBUG` is set.
- **What was using the PC (`host.usage`):** written after a reported delay (`renderer.input-delay`, `renderer.longtask`, `renderer.loop-lag`, `event_loop.stall`), at most once in 10 seconds, and every 5 minutes with `trigger: periodic` (`src/main/lag-record.ts`). CPU values are shares of the whole PC (0 to 100) over the `windowMs` before the line: `pcCpu` for everything, `mainCpu`, `windowCpu`, `gpuCpu` and `helpersCpu` for the app itself. One fully busy thread is 100 divided by `pcThreads`, so a window stuck on its own work reads as a few percent. Memory is in MB: `pcFreeMb`, `mainRssMb`, `mainHeapMb`, `windowMb` and so on. `started*` covers what sessions, terminals and the app started, from the process tracker's last sample (`startedAgeMs` old, left out after a minute), with the three largest programs by CPU and by memory; `gitnexusIndex` says whether a GitNexus index was among them. A janitor sweep or session-list write is not in the line: `worktree.janitor_sweep` and `store.flush_index` are logged when they end (a write only from 25 ms), so one was running if its `ts` minus `durationMs` is before the snapshot and its `ts` after it. Delays that include the PC's sleep or a hidden window are not reported.
- **Privacy:** every string field and `meta` value is length-capped and scrubbed through `redactSecrets()`; sensitive keys (tokens, API keys, prompts, transcript bodies) are replaced with `[redacted]`.
- **Export diagnostics:** in **Settings → About & doctor**, use **Export diagnostics** (local desktop owner only, `app:exportDiagnostics`) to save a redacted JSON bundle via the native save dialog. The bundle packages recent `diagnostics.jsonl`, `incidents.jsonl`, a redacted tail of `main.log`, app/runtime metadata, and top-level `<userData>` storage sizes without reading transcripts, prompts, settings, or secrets.

## Antigravity turn recovery

If the app reports **Antigravity stopped sending updates without confirming the turn ended** or
**Antigravity did not acknowledge the interrupt**, it stops the stuck CLI and keeps any reply already
received. Inspect the workspace before resending: the CLI may have changed files, and Vocs Code does
not replay queued messages after this recovery. The offline cases are in
[`tests/acp-turn-state.test.ts`](../tests/acp-turn-state.test.ts).

## Credential endpoint transport

Policy: `src/shared/endpoint-policy.ts`.

## Relay operations

The account-isolated relay requires `ACCOUNT_ASSERTION_SECRET` to match on the landing and relay, plus a stable relay-only `DEVICE_ROUTE_SECRET` for account-tagged device ids; do not rotate the latter without a device-id migration. See [`relay/README.md`](../relay/README.md) before changing either secret.

## Environment variables

Search `src/`, `scripts/`, `resources/` and `tests/` for `VOCS_CODE_`, `VOCS_` and `HARNESS_` to find the variables the app and the suites read.

The live suites need the corresponding runtime installed and logged in, and they spend real API credit.
