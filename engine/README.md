# Vocs Engine workspace

- `core`: dependency-free Session reducer and replayable state snapshots.
- `protocol`: typed client and worker v1 JSON codecs and golden wire fixtures.
- `store`: transactional SQLite persistence for one engine profile.
- `transport`: local request/reply interface and private file mailbox.
- `runner`: worker supervision over stdio, plus the offline `vocs-fixture-worker`.
- `cli`: `vocs-engine`, the standalone engine process and reference client.

From the repo root, run `node scripts/engine-check.mjs static` for formatting and Clippy, and `node scripts/engine-check.mjs test` for the Rust tests. Install Rust through rustup; `rust-toolchain.toml` selects the workspace toolchain.

## CLI

Build from `engine/` with `cargo build --locked -p vocs-engine-cli`. For the standalone package, its install steps and the acceptance report, see [`docs/ENGINE.md`](../docs/ENGINE.md). Use an absolute state path on a supported private local filesystem, outside the desktop profile and separate from any Job workspace. The CLI refuses (exit 2) a state directory or Job workspace inside a Vocs Code desktop profile: `Vocs Code` or `Vocs Code (Dev)` under `%APPDATA%` or `%USERPROFILE%\AppData\Roaming` (Windows), `$XDG_CONFIG_HOME` or `~/.config` (Linux), or `VOCS_CODE_USER_DATA`. If none of those variables is set, it refuses every directory. `serve` starts the offline Pi engine. The owner-only `chat` pilot takes the same exclusive lock instead of running the mailbox. The reference transport does not listen on the network.

Initialize from a trusted terminal. **The grant file is a credential.** Keep the redirection target in a private directory, use UTF-8 without BOM, and never put the token in arguments, logs or commits. These examples use shell variables for native absolute paths (`C:/…` on Windows). Use PowerShell 7.4+ or a shell that preserves UTF-8 when redirecting stdout.

```sh
vocs-engine init --state "$state" --workspace "$workspace" > "$grant"
```

`init` gives the owner Bot creation and creation in each explicit `--workspace` (repeatable). While the engine is stopped, use `grant create --state "$state" --client-id viewer --session-id "$session" --view` to issue a narrower grant. Select exactly one scope: `--session-id`, `--workspace`, or `--bot`. Only `--view`, `--control`, and `--approve` set permissions; none implies another. Use `grant revoke --state "$state" --grant-file "$viewerGrant" --session-id "$session"` to revoke that scope. Revoke an inherited Session grant separately from a creation grant.

`serve --config` accepts this shape (paths below are examples for Windows; use the `.exe` suffix there):

```json
{
  "worker": {
    "program": "C:/fixture/vocs-cli-fixture-worker.exe",
    "args": ["normal"],
    "env": {}
  },
  "harness": {
    "id": "pi", "runtime": "sdk",
    "model": {"provider": "offline", "model": "fixture"},
    "sdk": "C:/fixture/sdk", "profile": "C:/fixture/worker-profile"
  },
  "resources": "C:/fixture/resources",
  "limits": {"max_workers": 2},
  "readiness": [
    {"route": "claude-code", "binary": "C:/tools/claude.exe"},
    {"route": "antigravity", "binary": "C:/tools/agy.exe"}
  ]
}
```

Use only trusted worker programs. The environment is explicit and not inherited; `args` and `env` default to empty. An `env` value equal to `{session_state}` is replaced with that Session's absolute worker state directory; no other interpolation is performed. After `max_workers` (1–16, default 2), admission still returns a receipt, but dispatch fails instead of queuing. Runner timeouts (`start_timeout_ms`, `stop_grace_ms`, `exit_grace_ms`, `termination_grace_ms`) range from 0 to 60,000 ms. `stderr_bytes` ranges from 0 to 1 MiB, `inbound_messages` from 1 to 128, and `outbound_messages` from 1 to 32, plus the runner's reserved stop slot. Omitted limits use the runner defaults; unknown config keys are errors. `info` and `doctor` require a current grant of any scope. Doctor checks this local target only. The optional `readiness` list takes up to eight entries, in report order, with an absolute CLI path (or `null` for an unconfigured binary). Omit the list to keep just the five local checks. Use a worker that supports `doctor` (such as the Node worker bundle) and trusted vendor installations. The worker receives the same explicit configuration as a Session worker, with `{session_state}` pointing to a disposable private probe directory under the state directory. No parent environment is inherited. Configure only the environment needed for the intended profile.

Run `vocs-engine doctor --state "$state" --grant-file "$grant"`. The `runner.doctor` request returns immediately, with the five local checks and the provider results from the last completed probe. At most one readiness worker runs at a time, on a separate thread. No client, including a viewer, can trigger a refresh until 30 seconds after the last completion. Until there is a result, the provider checks are `unknown`.

The reply includes `readiness: { "state": ..., "checked_ms": ... }`. `checked_ms` is the engine's completion time in Unix milliseconds, or `null` if no probe has completed. `never` means no routes are configured; `running` means a probe is in progress; `fresh` means the last completion is under 30 seconds old; `stale` means the reply carries expired results and has started a refresh. The CLI polls for a completion no older than the millisecond the command started (a fast failing probe can finish within that millisecond), unless no routes are configured. Its `--timeout-ms` is a total wait (default 60,000 ms); expiry returns exit 3, not a stale result. An engine stop cancels the probe and ends its tree without publishing its result.

The checked-in `src/engine-worker/probe-budget.json` defines the shared timing budget. Routes run in parallel. Claude Code uses `--version` and then `auth status --json` (3 seconds each); Antigravity uses ACP initialize/list-sessions (12 seconds plus up to 1.5 seconds for child exit). Allow up to 5 seconds for Windows child-tree shutdown. The runner adds a 3.5-second startup and wire margin to the longer route budget (18.5 seconds), giving a 22-second probe deadline. Tree cleanup then uses `termination_grace_ms` capped at 2 seconds for readiness only. The default CLI wait covers the 30-second freshness window plus the probe and its cleanup. A worker failure completes the refresh with `unknown` for all configured routes and a redacted reason.

| Status | Meaning |
| --- | --- |
| `ready` | The check reports ready. |
| `missing` | No executable is configured or launchable. |
| `incompatible` | The executable did not pass the version check. |
| `sign_in_needed` | The official CLI reports that sign-in is needed. |
| `route_verified` | The CLI reports the expected route and the checked launch environment permits it. This is not proof of quota, billing entitlement or a successful turn. |
| `route_mismatch` | The CLI reports a different auth method or the launch environment overrides the subscription route. |
| `target_unavailable` | The target cannot be reached. |
| `unknown` | The probe did not establish the route (for example, a timeout, unexpected output or worker failure). |

`doctor` never signs in, sends a prompt, reads a credential file, creates a Session or records an event. The official CLI manages its own saved sign-in. Antigravity's account probe removes API-key and ADC overrides; neither route attempts a paid fallback. The CLI retains the worker's safe advice and version text (up to 256 UTF-8 bytes each) and optional auth method. The worker and engine suppress unsafe text, including private paths, account diagnostics and configured secret values.

Before `ready` the worker may send only `event` and `native_ref` lines; a `fatal` before `ready` is a start failure, and any other message before `ready` is a protocol violation.

Start in one terminal and leave it running while using commands in another:

```sh
vocs-engine serve --state "$state" --config "$config"
```

```sh
vocs-engine session create --state "$state" --grant-file "$grant" --kind job --workspace "$workspace" --intent-id create-1
vocs-engine control acquire --state "$state" --grant-file "$grant" --session-id "$session" --generation 0 --revision 1 --intent-id acquire-1
vocs-engine turn submit --state "$state" --grant-file "$grant" --session-id "$session" --generation 1 --revision 2 --text 'Offline fixture' --intent-id turn-1
vocs-engine session events --state "$state" --grant-file "$grant" --session-id "$session" --follow --after-seq 0
vocs-engine approval decide --state "$state" --grant-file "$grant" --session-id "$session" --attempt-id "$attempt" --approval-id "$approval" --decision allow_once --intent-id decide-1
vocs-engine stop --state "$state"
```

Set `$session` from the creation receipt and `$attempt`/`$approval` from `session get` or `approval.requested`. `--decision deny` is also supported. Use the current controller generation and read the Session's revision before each new turn. A receipt says **admitted**, not completed. Retrying after a lost reply requires the original intent ID and unchanged operation fields; read the outcome separately. With `--follow`, stdout is NDJSON; reconnect with `--after-seq` set to the last event you consumed. Disconnecting does not stop an attempt or decide its pending approval.

`session stop --attempt-id` stops an active attempt. `session stop-worker --writer` stops an idle worker without changing its last outcome; use the writer number from `session get`. Wait for confirmed cleanup before creating a Job successor with `--predecessor`. The top-level `stop` requests shutdown of the engine and all its workers. Wait for `serve` to exit before running owner commands. Use `session reconcile --writer-stopped` only after confirming the writer has stopped; recovery never replays an admitted turn.

Client stdout contains only JSON replies or event lines. Diagnostics go to stderr. Exit codes: **0** success (or admission), **1** protocol error from the engine or an owner command (including `NOT_FOUND` when revoke matches no grants), **2** usage or invalid local config, **3** unavailable engine or store, timeout, or an already-running engine for an exclusive command. Client requests accept `--timeout-ms` from 1 to 60,000 (default 5,000) per mailbox exchange, including each `--follow` poll. `doctor` uses the separate total wait above. A timeout is not cancellation.

**Upgrade:** back up the closed state directory before opening a store. Schema 1 upgrades to 2 on open, even for offline Pi. Older binaries cannot open the upgraded store.

### Foreground chat

`vocs-engine chat --state <state> --config <config> --grant-file <owner-grant> --workspace <empty-directory> [--session-id <id>]` requires an attached terminal. Use the [owner pilot runbook](../docs/ENGINE.md#foreground-subscription-chat-owner-pilot) for provider restrictions, setup, confirmation and recovery limits. Mailbox commands including `session reconcile` cannot act on chat Sessions.

### Offline Pi proof

On Windows or Linux, with Node 22 and Pi SDK 1.8.0 installed separately, run from the repo root:

```sh
VOCS_CODE_PI_SDK_PACKAGE_DIR=/absolute/path/to/@earendil-works/pi-coding-agent node scripts/engine-check.mjs pi
```

This builds `dist/engine-worker/worker.mjs` and runs `pi_offline` against the built `vocs-engine`. The normal `test` mode leaves these cases ignored. No Electron app, provider account, or existing Pi profile is needed.

For the separate offline readiness proof (ENG-09), run `node scripts/engine-check.mjs readiness`. It uses the same worker bundle with fake Claude Code and Antigravity CLIs, requires exactly one passing acceptance case, and needs no Pi SDK or provider account.

To run either proof, or the whole `test` suite, against a built package instead of this checkout, add `--package <package-dir>`. The CLI tests then start the packaged `vocs-engine` (through `VOCS_ENGINE_BIN`), and the opt-in proofs use the package's worker bundle and resources.

The Pi test prepares a fresh Pi profile without `auth.json`: it copies `tests/fixtures/pi-scripted-provider.mjs` to `extensions/scripted.js` and writes `settings.json` with `{"compaction":{"enabled":false},"retry":{"enabled":false}}`. The provider answers in-process; its base URL uses a closed loopback port. The engine does not prepare or seed the profile.

In `serve --config`, set `worker.program` to the absolute Node executable. A production config passes only the absolute bundle path in `worker.args`; the offline proof adds `--require` and the absolute path of its Node launch probe before the bundle path. Supply only `PATH`, `SystemRoot` on Windows, `TMPDIR`, `TMP` and `TEMP` set to `{session_state}`, `PI_OFFLINE=1`, and `PI_TELEMETRY=0` in `worker.env` (the values are strings). Use absolute `resources`, `harness.sdk`, and `harness.profile` paths; set the harness to `pi` / `sdk` with `model: {"provider":"vocs-offline","model":"scripted"}`. Use a disposable workspace for a Job Session; a Bot Session has no workspace.

## Store

Use a private local database per engine profile, with one engine writer. Never open it for writing from another program. Stop the engine cleanly, then copy the database file for backup. If the engine crashed, let it recover and shut down cleanly before copying. The backup contains private grants and Session data; do not share it. For export, use authorized snapshots and event pages and redact sensitive material before sharing.

The store commits before returning dispatch effects. On reopen it fences every in-flight attempt to `Unknown` and never redispatches it. This slice does not reattach to a surviving worker. After `WriteUncertain`, close and reopen before checking the saved receipt with the same intent; don't assume the write failed. Operations and events are not pruned in this slice.

Commit `writer.started` before calling the runner: it means the engine is about to start, or has started, this Session's worker. Then record the attempt as starting. A live writer may serve later turns of the same Session, but holds its workspace against other Sessions even after a terminal turn. Losing the worker channel fences the attempt and makes its live writer unproven in the same event. Fence the current in-flight attempt before recording its writer's stop. Writers are numbered per Session; a report about a replaced or cleared writer is recorded as `writer.report_ignored` without changing the fence. Recovery marks any remaining live writer unproven; confirm termination before starting another worker or handing off the workspace. If reconciliation only clears the writer fence, `writer.reconciled` records the owner's reason without changing the attempt outcome.

Doctor `detail` sanitisation is the producer's responsibility and is tested with the engine checks in S2b and the provider checks in S3d.

The store keeps the last native reference as private per-Session adapter state, not a client-visible fact. Its JSON object is capped at half the worker line limit to leave room for the rest of `start`; the runner still validates the assembled line.

The engine supplies canonical workspace identities, validated canonical requests, opaque IDs and grant tokens. Creating a Bot Session or a Job Session for a specific workspace requires view and control on the corresponding creation grant. Creation grants never grant access to existing Sessions; a successor also requires view and control on its predecessor. The creator receives a separate Session grant with the creation grant’s view, control and approve permissions. Revoke the Session grant separately to remove that access.

Event pages hold at most 256 events and accept correlation IDs of 1–200 characters. A client event must fit the encoded v1 reply even with the largest escaped correlation ID. A single oversized worker observation is kept and reported as `EventDoesNotFit`, not skipped. `open` rejects configurations above 65,536 turns per Session or 4 MiB of raw turn input; the encoded reply limit still applies.

## Runner

Process supervision is **not a sandbox**. Use trusted workers. Windows runs the suspended worker in a kill-on-close Job Object; Linux uses a new process group. Linux descendants must stay in the group, and the runner must be the sole owner of child reaping. The integration suite and CI build target Windows and Linux. Other targets select a fallback that refuses to dispatch a worker; they are not covered by runtime tests or the CI build matrix. Use absolute program and working-directory paths and a complete explicit environment. The recorded PID and OS start time are evidence, not authority to act on a saved PID.

`Limits::default()` allows 10 seconds for `ready`, 3 seconds for a turn outcome after requesting stop, 2 seconds for exit after requesting stdin closure, and 2 seconds to observe termination after escalation. The stderr tail retains 16 KiB. The outbound queue holds 8 commands plus a reserved stop slot. When the 32-message inbound queue fills, reading pauses and the stdout pipe applies backpressure. Each line is limited to 4 MiB including LF. An oversized or invalid line ends typed delivery with a distinct diagnostic.

Keep the worker handle with the engine, not a client connection. Supply the stop-request timestamp from the engine clock; use `observe_exit` for a spontaneous exit. Stop reports the observed outcome, leader status and tree proof separately, without dropping containment. On Linux, any group signal is sent before reaping the leader. An empty tree alone is insufficient: the runner must also observe stdout EOF and all pipe threads ending. On an `Unproven` return, the runner cancels nonblocking pipe polling, drops the inbound receiver to wake any blocked sender, and joins the I/O threads; cancellation does not count as EOF.

`vocs-fixture-worker` accepts named fault scenarios or a JSON argument with a `turns` list. Each turn supplies `events` (normalized SessionEvents) and optionally a `decision` (`allow_once` or `deny`) to request an approval and check the reply.

## Transport

The local file mailbox uses an owner-only state directory, with a 4 MiB frame limit, up to 64 pending requests, and a 60-second age limit for uncollected replies. The engine must service the mailbox regularly to prune those replies. Clients poll for Session events with a cursor. The client grant is the only credential allowed in a frame; never put provider secrets in the mailbox or log frames or grants.

The mailbox is for trusted apps running under one OS account. Other apps running as that same user can still see or change owner files. Use no secrets in fixture runs; unattended use requires a separately qualified isolation boundary.

The state directory itself must be private to its owner; Windows also permits SYSTEM and Administrators. On Windows, another account can redirect the path only if it can both move a component out of the way and create a replacement in its parent. On Linux, a parent writable by others must have the sticky bit, and the next component must belong to the current user or root. Someone who can delete an ancestor but cannot replace it can deny service, but cannot redirect the path or read the state.

The transport passes the original request JSON to the engine for protocol decoding. If the mailbox itself rejects a frame, it sends `INVALID_REQUEST` without a request ID. An incompatible protocol version or operation is for the engine to answer, not the transport.

The reference implementation supports fixed NTFS/ReFS volumes on Windows and fixed ext-family/XFS volumes on Linux when the backing devices can be verified. Unqualified local filesystems are reported separately from network, removable, and FUSE volumes. The mailbox flushes each staged file before renaming it without replacement. A failed publish leaves the request for redelivery after a 50 ms backoff; already committed intents return their stored receipt without repeating effects. A timeout or crash is not cancellation, and the mailbox does not guarantee exactly-once execution; retry mutating requests through the engine's intent and receipt contract.
