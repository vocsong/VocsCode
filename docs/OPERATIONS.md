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
