# Vocs Engine package

The Vocs Engine is a standalone local process that owns agent Sessions, approvals and worker processes without the Vocs Code desktop app. This guide covers the packaged build. The CLI reference, config schema and store rules are in [`engine/README.md`](../engine/README.md); the design is in [`docs/specs/2026-12-06-vocs-engine.md`](specs/2026-12-06-vocs-engine.md).

The pilot is offline-first. Live provider routes (ENG-10, ENG-11) are owner-operated and not part of this package's proof.

## What's in the package

`node scripts/package-engine.mjs [--out <dir>]` writes `vocs-engine-<version>-<os>-<arch>/` (default under `dist/engine-package/`):

| Path | Purpose |
| --- | --- |
| `bin/vocs-engine[.exe]` | The engine process and reference CLI (release build). |
| `worker/worker.mjs` | The self-contained Node worker bundle. Every npm dependency is inlined and it imports only Node built-ins; the build fails if anything else stays external. The worker supports offline Pi and foreground Claude text chat. The unused Cursor SDK is stubbed. |
| `resources/pi/`, `resources/skills/vfeature/pi/builder-wake.ts` | Pi extensions the worker loads. Point `resources` in the serve config here. |
| `ENGINE.md`, `LICENSE` | This guide and the licence. |
| `manifest.json` | Version, target, source commit and whether the checkout had uncommitted changes, the wire protocol version (one version, read from `engine/protocol`, covers the client and worker protocols), worker and Pi SDK versions, external dependencies, and every file with its size and SHA-256. |
| `SHA256SUMS` | Checksums of every other file, in `sha256sum -c` format. |

Supported targets are Windows and Linux on x64. Packaging or smoking on any other OS or architecture fails with a reason. An engine binary built for an unsupported OS refuses to dispatch a worker rather than running without containment; no such build is tested.

## Dependencies

| Dependency | Required | Why |
| --- | --- | --- |
| Node 22.19 or later | Yes | Runs `worker/worker.mjs`. Set `worker.program` to its absolute path, and put its directory on `worker.env.PATH`: a Pi turn starts the Pi SDK in a second Node process, found beside the `pi` shim or on that `PATH`. |
| Pi SDK (`@earendil-works/pi-coding-agent`, version in `manifest.json`) | Only for Pi turns | Installed separately; set `harness.sdk` to its package directory. Not needed for `init`, `doctor` or Session admission. |
| Official `claude` and `agy` CLIs | No | Both are optional for `doctor`. Claude chat requires the official Claude Code CLI and a dedicated signed-in profile. No login or credential copying by the engine. |

The package needs no Electron runtime or desktop install, and installs nothing globally. The engine opens no network listener (its transport is a file mailbox) and writes only under the state directory and the Session worker directories inside it; the smoke checks that a disposable home is left unchanged. It has no code that changes OS network or proxy settings, which no test observes.

## Install and check

**Before upgrading:** back up the closed state directory. Opening the store (including with `serve` or grant management) upgrades schema 1 to schema 2. This is forward-only: older binaries refuse the upgraded store. Existing Sessions remain offline Pi.

1. Verify the download: `sha256sum -c SHA256SUMS` on Linux, or compare `Get-FileHash -Algorithm SHA256` output with `SHA256SUMS` on Windows.
2. Unpack anywhere you own. Use disposable directories. Vendor CLIs may also manage their own profile and cache.
3. Run `bin/vocs-engine --version`; it prints `{"engine_version": "<version>"}`.
4. Choose a private state directory **outside** every Vocs Code desktop profile. The engine refuses (exit 2) a state directory or Job workspace inside `Vocs Code` or `Vocs Code (Dev)` under any appData root the desktop app may use: `%APPDATA%` and `%USERPROFILE%\AppData\Roaming` on Windows, `$XDG_CONFIG_HOME` and `~/.config` on Linux, plus a `VOCS_CODE_USER_DATA` override. If none of those variables is set, it refuses every directory rather than guess. A Roaming folder redirected somewhere that `APPDATA` does not name is not detected.
5. `bin/vocs-engine init --state <state> --workspace <workspace> > <grant>`. **The grant file is a credential**; keep it private and out of logs.
6. Write a serve config (below), start `bin/vocs-engine serve --state <state> --config <config>`, and run `bin/vocs-engine doctor --state <state> --grant-file <grant>` from another terminal.

A minimal Pi config for the package, with absolute paths:

```json
{
  "worker": {
    "program": "/usr/bin/node",
    "args": ["/opt/vocs-engine/worker/worker.mjs"],
    "env": {
      "PATH": "/usr/bin",
      "TEMP": "{session_state}", "TMP": "{session_state}", "TMPDIR": "{session_state}",
      "PI_OFFLINE": "1", "PI_TELEMETRY": "0"
    }
  },
  "harness": {
    "id": "pi", "runtime": "sdk",
    "model": {"provider": "vocs-offline", "model": "scripted"},
    "sdk": "/opt/pi-sdk/node_modules/@earendil-works/pi-coding-agent",
    "profile": "/srv/vocs-engine/pi-profile"
  },
  "resources": "/opt/vocs-engine/resources",
  "limits": {"max_workers": 1}
}
```

On Windows add `SystemRoot` to `worker.env`. The worker environment is explicit and never inherited. Use a Pi profile dedicated to the engine, not the desktop app's; the engine does not enforce this beyond the worker refusing a profile that holds `auth.json`.

Process supervision is containment, **not a sandbox**: Windows uses a kill-on-close Job Object and Linux a process group. Run only trusted workers, as the account that owns the state directory.

Default limits, all configurable under `limits` (see `engine/README.md` for the ranges): `max_workers` 2; 10 s for a worker's `ready`, 3 s for a turn outcome after a stop request, 2 s for exit after stdin closes and 2 s to observe termination after escalation; a 16 KiB stderr tail; 8 queued commands plus a reserved stop slot; 32 queued inbound messages. Fixed bounds: 4 MiB per wire line and mailbox frame, 64 pending mailbox requests, and 60 s before an uncollected reply expires.

## Foreground subscription chat (owner pilot)

**Not live-qualified.** Stop `serve` first. `chat` takes the same exclusive engine lock and never polls mailbox requests. This is a direct-user guard, not a security boundary against another program under the same OS user. Use only a trusted package and owner-controlled configuration. Do not use this with automated callers. The database upgrade to version 2 is forward-only: back up the closed state directory first. Existing Sessions remain offline Pi.

1. Initialize a separate private state directory with one **empty** disposable workspace as in step 5. Keep the original owner grant. A delegated grant, including one named `owner`, is insufficient.
2. For Claude Code, use the official sign-in for a dedicated, privately owned `CLAUDE_CONFIG_DIR` on that machine. Do not put credentials in the config. Start with the package config above, remove the Pi environment variables, set `HOME` (Windows: `USERPROFILE`, `SystemRoot` and the applicable app data paths), and set `limits.start_timeout_ms` to 30000. Replace the entire `harness` with this shape using absolute paths and a supported model:

   ```json
   {"id":"claude-code","runtime":"sdk","model":{"provider":"claude-code","model":"<model-id>"},"sdk":"/opt/claude/cli.js","profile":"/private/claude-chat"}
   ```

   Here `sdk` names the official CLI executable or its `cli.js` entry, not an npm shell shim. `profile` is the dedicated Claude config directory. The adapter uses an empty tool set, no settings sources, no MCP servers and no persistent native conversation. It checks the CLI login and SDK account; this does not verify your remaining allowance. Do not proceed under an unknown billing route. Antigravity is blocked before Session creation: ACP sign-in does not prove tools can be disabled.
3. From an attached terminal run `vocs-engine chat --state <state> --grant-file <grant> --workspace <workspace> --config <config>`. Enter text and put `/send` on its own line. Inspect the escaped text and route before typing the fresh confirmation code. Refusal, EOF or `/quit` exits. Text starting with `/` (for example `/help`) ends the chat without submitting that turn. No tools, fallback route or automatic retries. A follow-up in the same process uses the same conversation. If the writer or outcome is unknown, stop. The pilot has no chat reconciliation command. Do not unlock, delete or reuse the affected workspace, retry the prompt or run mailbox reconciliation. Preserve the state for inspection. Confirm the old process tree has stopped before starting unrelated work with a new private state directory and a different disposable workspace.
4. Reopen with the same arguments plus `--session-id <id>` to inspect journal history. A completed conversation is read-only after exit. After a clean stop, start a new Session for more chat. Failed or cancelled turns end the conversation; they are not resumed. Keep the journal private: it contains the conversation.

**Proof.** Offline: from the checkout run `node scripts/engine-chat-smoke.mjs <packaged-engine-binary> <packaged-worker.mjs>` with the same candidate. This exercises two confirmed turns via a fake CLI, escaped journal replay, route and workspace refusals (including blocked ACP), slash rejection, a known failure and a worker crash with a live child. Live: owner only, after reviewing the route and vendor terms, initiate one synthetic turn and reopen on VOCS-PC (ENG-10), then repeat with independently authorized clean Linux (ENG-11). Record package digest, OS, CLI version, route, outcome and reopen separately, without account data, prompts or tokens. Record a blocked provider as blocked. Never use the test harness to drive a real account.

## Clean-host smoke

`node scripts/engine-smoke.mjs <package-dir> [--keep]` is the packaged smoke for ENG-01 and ENG-08. In order, it:

1. checks every entry in `SHA256SUMS`;
2. copies the package outside the checkout (`%LOCALAPPDATA%` on Windows, the OS temp directory on Linux, or `VOCS_ENGINE_SMOKE_ROOT`), and creates a disposable home, `APPDATA`/`XDG_CONFIG_HOME` and temp directory with a fake Vocs Code desktop profile inside; the packaged binary runs with only these, a minimal `PATH` and, on Windows, `SystemRoot`;
3. runs `--version` and `init`, then writes a serve config with two provider routes that have no executable, so `doctor` must launch the packaged `worker/worker.mjs` from the copy. The worker's home and appData variables also point at the disposable home;
4. starts `serve`, then runs `info`, `doctor` (the local checks must be ready, and both routes must come back `missing` from the packaged worker; a worker that fails to load reports `unknown` and fails the case), a Bot Session create and read-back, and `stop`, which must end `serve` with exit 0;
5. checks that `init` with state inside the desktop profile is refused, and that no file under the disposable home, including the desktop profile, was added, removed or changed;
6. if `serve` was started and has not closed (a stop timeout or an earlier failure), kills it, forcibly if the first kill is ignored, and records a failure; if it still has not closed, the smoke directory is kept and the report names it;
7. checks that the grant token appears on no command's stderr (every command, including retries and those run before the token existed) and nowhere in `serve`'s output. Every source is scanned, and the report names each place the token was found. When `serve` closed, that output is complete; when it never closed, only the output captured so far is checked (the report says so), and step 6 has already failed the run. If `init` issued no token, the case fails;
8. removes the smoke directory unless `--keep` was given or step 6 kept it; a failed removal is recorded as one more failing case.

If a command throws during steps 3 to 5, the rest of those steps is skipped and a failure is recorded; steps 6 to 8 still run. It prints one JSON report with a result per case and exits 1 if any case fails. It needs no network, provider or sign-in. CI runs it on Windows and Linux in the `package` job of `.github/workflows/engine-core.yml` and uploads the package and the report as artifacts.

## Acceptance report

Offline baseline for S4: ENG-01 to ENG-09, ENG-12 and ENG-13, from the packaged artifact on Windows and Linux. The `package` job in `engine-core.yml` builds the package on `windows-latest` and `ubuntu-latest`, then runs these against it:

- `scripts/engine-smoke.mjs` (ENG-01, ENG-08);
- `node scripts/engine-check.mjs test --package <dir>`: the whole Rust suite, with every CLI integration test driving the packaged `vocs-engine` binary instead of the Cargo build. The fixture worker is still Cargo-built, since the package ships only the Node worker;
- `node scripts/engine-check.mjs readiness --package <dir>`: ENG-09 with the packaged binary and worker bundle.

The Pi proof needs the Pi SDK, which CI does not install. Run `node scripts/engine-check.mjs pi --package <dir>` with `VOCS_CODE_PI_SDK_PACKAGE_DIR` set, on a host that has the SDK. Crate-level cases (core, store, transport, runner) don't start the binary; they run in the same suite and in the `workspace` job.

The table says where each case runs against the package and which tests prove it. Observed results, with the commit, runs and versions they come from, are under [Recorded results](#recorded-results); a case is accepted only where a run is recorded there.

| Case | Runs on | Evidence |
| --- | --- | --- |
| ENG-01 Clean install, version, doctor | Windows, Linux (CI) | Smoke on the packaged artifact: checksums, `--version`, `init`, `serve`, `info`, `doctor` (including a run of the packaged worker), Bot Session create and get, `stop`. `manifest.json` lists the dependencies. Unsupported targets: `package-engine.mjs` and the smoke refuse with a reason. |
| ENG-02 Offline Pi turn, no network | Windows (owner host) | `pi_offline::eng02_offline_turn_finishes_and_stops_the_worker` via `engine-check.mjs pi --package`. The network probe records loopback-only calls plus its own canaries. Not run on Linux: CI has no Pi SDK. |
| ENG-03 Approval survives CLI loss; allow and deny | Fixture: Windows, Linux (CI). Real write: Windows (owner host) | `process::eng03_allow_once_survives_client_death` and `process::eng03_deny_survives_client_death` (packaged binary in CI); `pi_offline::eng03_allow_once_valid_after_client_disconnect` and `pi_offline::eng03_deny_valid_after_client_disconnect` (packaged, owner host). |
| ENG-04 Lost reply, controller handoff, viewer cannot approve | Windows, Linux (CI) | `process::eng04_abandoned_receipt_is_recoverable_after_takeover_and_eng12_grants_are_scoped` (packaged binary); reducer cases in `engine/core/tests/lifecycle.rs`. |
| ENG-05 Crash around dispatch and receipts | Windows, Linux (CI) | `process::eng05_active_crash_is_unknown_and_recovery_does_not_redispatch` (packaged binary); `store` tests `child_process_crashes_and_exclusive_writer`, `crash_recovers_idle_live_writer_and_blocks_dispatch_and_successor` and `idle_worker_stop_request_is_durable_and_duplicate_intents_have_no_effect`. |
| ENG-06 Stop, late completion, unknown state | Windows, Linux (CI) | `engine/runner/tests/supervision.rs`: `graceful_stop_observes_a_cancelled_outcome_and_exit`, `ignored_stop_escalates_without_inventing_an_outcome`, `late_completion_wins_without_erasing_stop_request` and `descendant_outlives_the_leader_but_not_the_tree_stop`; also `process::workers_are_limited_without_blocking_other_sessions_or_inventing_stop_outcomes` (packaged binary). |
| ENG-07 Cursor streams and access rejection | Windows, Linux (CI) | `process::eng07_bad_frames_receive_codes_and_a_lost_reader_does_not_block_others` (packaged binary); `transport` poll tests `resumes_deduplicates_and_stops_at_a_gap` and `rejects_another_sessions_events_without_advancing`; `store` `read_grants_and_intent_conflicts_do_not_leak_or_write`. These prove a client that never collects its replies does not block other clients' requests; that a slow client cannot stall an active worker rests on the worker channel being separate from the mailbox, not on a test. |
| ENG-08 Legacy desktop data untouched | Engine half: Windows, Linux (CI). Desktop half: not run against the package | **Engine half, tested:** a state directory inside `Vocs Code`, `Vocs Code (Dev)` or a `VOCS_CODE_USER_DATA` profile is refused by `init` and by a client command, and a Job workspace inside any of the three is refused by `grant create` and `init`, with each fixture profile byte-identical afterwards. The default appData root is checked even when `APPDATA`/`XDG_CONFIG_HOME` points elsewhere. With no locatable root, or a path that cannot be resolved for a reason other than a missing component, every directory is refused (`engine/cli/tests/desktop_profile.rs`, packaged binary). The `serve` admission path uses the same check but is not exercised with a profile path. In the smoke, the disposable home, which is also the worker's home, is unchanged, so neither process wrote provider settings there. **Not tested here:** that the desktop app still opens the same fixture through its own routes afterwards (S4 changes no desktop code path; the desktop E2E suite in `ci.yml` covers its own fixtures), and OS network or proxy settings (the engine has no code that changes them). |
| ENG-09 Invalid auth reports the real state | Windows, Linux (CI) | `readiness_offline::eng09_invalid_auth_reports_both_routes_without_dispatch_or_secret_leakage` via `engine-check.mjs readiness --package` (fake CLIs only); `tests/engine-worker-doctor.test.ts`. |
| ENG-12 Two thin clients, grant-scoped | Windows, Linux (CI) | `process::eng04_abandoned_receipt_is_recoverable_after_takeover_and_eng12_grants_are_scoped` (packaged binary). |
| ENG-13 Bot vs Job scope, successor linkage | Windows, Linux (CI) | `process::eng13_workspace_handoff_requires_proven_idle_worker_stop` (packaged binary); `core` `a_job_successor_waits_for_its_writer_and_never_inherits_an_approval`. That `core` test also rejects a Bot creation that names a workspace and a Job creation without one; nothing here proves a running Bot worker cannot read repository files, since supervision is not a sandbox. |
| ENG-10, ENG-11 Live providers | Not run | Owner-operated (S5). |
| ENG-14 vstack report binding | Not run | Later vstack slice. |

**Process and load bounds.**

- Workers are capped by `limits.max_workers` (1–16, default 2). A full engine fails dispatch instead of queuing (`process::workers_are_limited_without_blocking_other_sessions_or_inventing_stop_outcomes`).
- The mailbox holds at most 64 pending requests of up to 4 MiB each, and abandoned replies expire after 60 s (`transport` `queued_requests_are_fifo_and_bounded`, `abandoned_reply_expires_at_the_age_limit` and `read_stops_at_limit_after_file_grows`).
- Worker lines are capped at 4 MiB, and a blocked worker cannot grow the command queue (`runner` `oversized_unterminated_line_is_a_distinct_observation` and `blocked_stdin_cannot_block_stop_or_grow_the_queue`).
- The store refuses limits it cannot represent (`open_refuses_unrepresentable_configured_limits`).

These are bounds, not a load test: no throughput or latency target is claimed.

**Voxy's cloud computer.** Section 1 of the spec prefers it as the Linux proof host if it supports the local transport. It has not been run there: it was not reachable from the environment that built this slice, so whether the file-mailbox transport works on it is unknown, not refused. The Linux results above come from GitHub's `ubuntu-latest` runner instead. To record it, run `scripts/package-engine.mjs`, `scripts/engine-smoke.mjs` and `engine-check.mjs test --package` there, and add the result, or the actual blocker, under Recorded results.

### Recorded results

Results are recorded against the source commit that produced the package. A later commit that changes only this document does not change the engine, worker or resources, but it does change the package's `ENGINE.md` and checksums.

| Run | Source commit | Host and versions | Cases | Result |
| --- | --- | --- | --- | --- |
| [VocsCode · Actions run 48064536621](https://github.com/vocsong/VocsCode/actions/runs/48064536621), `package` job | `e80ac485` | GitHub `ubuntu-latest` x64, Node 22.23.5, Rust 1.99.1 | Smoke 11 of 11 (ENG-01, ENG-08). `test --package` 163 passed, 0 failed, only the 4 opt-in cases ignored, including `desktop_profile` 6 and `process` 29 (ENG-03 to ENG-08, ENG-12, ENG-13). `readiness --package` 1 of 1 (ENG-09). | Pass |
| Same run, `package` job | `e80ac485` | GitHub `windows-latest` x64, Node 22.23.5, Rust 1.99.1 | Smoke 11 of 11. `test --package` 169 passed, 0 failed, 4 opt-in ignored (Windows has six more transport tests). `readiness --package` 1 of 1. | Pass |
| Owner's Windows host | `e80ac485`, clean checkout | Windows 11 x64, Node 22.23.5, Rust 1.99.1, Pi SDK 1.8.0. Package `manifest.json` SHA-256 `72ff5443db67bbe8…`, `vocs-engine.exe` `7f0e4c42b3908074…`, `worker.mjs` `45b25f66be806a07…` | Smoke 11 of 11. `test --package` 169 passed, 0 failed, 4 opt-in ignored. `readiness --package` 1 of 1. `pi --package` 3 of 3 (ENG-02, and ENG-03 with a real write, allow once and deny). | Pass |
| Voxy's cloud computer | — | — | — | Not run (see above) |

With these runs, the offline baseline (ENG-01 to ENG-09, ENG-12, ENG-13) has a recorded pass from the packaged artifact on Windows and Linux, with three exceptions: ENG-02 and the real-write half of ENG-03 are Windows only, and ENG-08 covers the engine half only.
