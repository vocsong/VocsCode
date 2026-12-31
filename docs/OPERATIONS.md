# Operations

## Updating a source checkout

Run `npm run update` from an external terminal. On Windows, close the listed
Vocs Code windows, preview and other tools running from this checkout's
`node_modules`. The updater waits up to two minutes, then stops safely if
they remain open. It never kills processes.

The updater fast-forwards Git, sets aside dependencies and generated builds,
installs from the lockfile, checks Electron and rebuilds before starting.
If installation or build fails it restores the previous directories and removes
partial outputs that didn't exist before. Git stays at the pulled commit.
After an interruption, let any active update command finish, then retry
`npm run update` to recover the backup. Leave `.vocs-update/` intact.
To retry a failed launch without rebuilding, use `npm start -- --skipBuild`.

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
- **Schema:** one JSON object per line with `ts`, `run`, `level` (`debug|info|warn|error`), `subsystem` (`boot|ipc|sqlite|storage|session|worktree|harness|renderer`), `event`, optional correlation/timing fields (`sessionId`, `turnId`, `jobId`, `traceId`, `durationMs`, `ok`), and flat scalar `meta`. `debug` events are emitted only in development builds or when `VOCS_CODE_DEBUG` is set.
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
