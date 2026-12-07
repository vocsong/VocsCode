# Vocs Engine package

The Vocs Engine is a standalone local process that owns agent Sessions, approvals and worker processes without the Vocs Code desktop app. This guide covers the packaged build. The CLI reference, config schema and store rules are in [`engine/README.md`](../engine/README.md); the design is in [`docs/specs/2026-12-06-vocs-engine.md`](specs/2026-12-06-vocs-engine.md).

The pilot is offline-first. Live provider routes (ENG-10, ENG-11) are owner-operated and not part of this package's proof.

## What's in the package

`node scripts/package-engine.mjs [--out <dir>]` writes `vocs-engine-<version>-<os>-<arch>/` (default under `dist/engine-package/`):

| Path | Purpose |
| --- | --- |
| `bin/vocs-engine[.exe]` | The engine process and reference CLI (release build). |
| `worker/worker.mjs` | The self-contained Node worker bundle. It has no npm dependencies; only Node built-ins stay external. |
| `resources/pi/`, `resources/skills/vfeature/pi/builder-wake.ts` | Pi extensions the worker loads. Point `resources` in the serve config here. |
| `ENGINE.md`, `LICENSE` | This guide and the licence. |
| `manifest.json` | Version, target, commit, protocol versions (client v1, worker v1 revision 4), worker and Pi SDK versions, external dependencies, and every file with its size and SHA-256. |
| `SHA256SUMS` | Checksums of every other file, in `sha256sum -c` format. |

Supported targets are Windows and Linux on x64. Packaging on any other OS fails with a reason; the engine binary on an unsupported target refuses to dispatch a worker rather than running without containment.

## Dependencies

| Dependency | Required | Why |
| --- | --- | --- |
| Node 22.19 or later | Yes | Runs `worker/worker.mjs`. Set `worker.program` to its absolute path. |
| Pi SDK (`@earendil-works/pi-coding-agent`, version in `manifest.json`) | For Pi turns | Installed separately; set `harness.sdk` to its package directory. Not needed for `init`, `doctor` or Session admission. |
| Official `claude` and `agy` CLIs | No | Only for the readiness probe in `doctor`. The engine never signs in or reads their credentials. |

No Electron runtime, desktop install, global installer, network listener or provider setting is needed or changed.

## Install and check

1. Verify the download: `sha256sum -c SHA256SUMS` on Linux, or compare `Get-FileHash -Algorithm SHA256` output with `SHA256SUMS` on Windows.
2. Unpack anywhere you own. Nothing is written outside the directories you pass to the CLI.
3. Run `bin/vocs-engine --version`; it prints `{"engine_version": "<version>"}`.
4. Choose a private state directory **outside** every Vocs Code desktop profile (`%APPDATA%\Vocs Code`, `%APPDATA%\Vocs Code (Dev)`, `~/.config/Vocs Code`, or a `VOCS_CODE_USER_DATA` override). The engine refuses a state directory or grant workspace inside one, with exit 2.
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

On Windows add `SystemRoot` to `worker.env`. The worker environment is explicit and never inherited. Use a Pi profile dedicated to the engine, not the desktop app's.

Process supervision is containment, **not a sandbox**: Windows uses a kill-on-close Job Object and Linux a process group. Run only trusted workers, as the account that owns the state directory.

## Clean-host smoke

`node scripts/engine-smoke.mjs <package-dir> [--keep]` is the packaged smoke for ENG-01 and ENG-08. It:

- checks every entry in `SHA256SUMS`;
- copies the package outside the checkout (`%LOCALAPPDATA%` on Windows, the OS temp directory on Linux, or `VOCS_ENGINE_SMOKE_ROOT`);
- runs the packaged binary with a minimal explicit environment whose home, `APPDATA`/`XDG_CONFIG_HOME` and temp directories are disposable, with a fake Vocs Code desktop profile inside;
- runs `--version`, `init`, `serve` with the packaged worker, `info`, `doctor` (state directory, store and worker program ready), a Bot Session create and read-back, and `stop`, checking that `serve` exits 0 and that the grant token never appears on stderr;
- checks that `init` inside the desktop profile is refused, and that no file under the disposable home, including the desktop profile, was added, removed or changed.

It prints one JSON report with a result per case and exits 1 if any case fails. It needs no network, provider or sign-in. CI runs it on Windows and Linux in the `package` job of `.github/workflows/engine-core.yml` and uploads the package and the report as artifacts.

## Acceptance report

Offline baseline for S4: ENG-01 to ENG-09, ENG-12 and ENG-13, from the packaged artifact on Windows and Linux. The `package` job in `engine-core.yml` builds the package on `windows-latest` and `ubuntu-latest`, then runs these against it:

- `scripts/engine-smoke.mjs` (ENG-01, ENG-08);
- `node scripts/engine-check.mjs test --package <dir>`: the whole Rust suite, with every CLI integration test driving the packaged `vocs-engine` binary instead of the Cargo build. The fixture worker is still Cargo-built, since the package ships only the Node worker;
- `node scripts/engine-check.mjs readiness --package <dir>`: ENG-09 with the packaged binary and worker bundle.

The Pi proof needs the Pi SDK, which CI does not install. Run `node scripts/engine-check.mjs pi --package <dir>` with `VOCS_CODE_PI_SDK_PACKAGE_DIR` set, on a host that has the SDK. Crate-level cases (core, store, transport, runner) don't start the binary; they run in the same suite and in the `workspace` job.

| Case | Status | Evidence |
| --- | --- | --- |
| ENG-01 Clean install, version, doctor | Pass (Windows, Linux) | Smoke on the packaged artifact: checksums, `--version`, `init`, `serve`, `info`, `doctor`, Bot Session create and get, `stop`. `manifest.json` lists the dependencies. Unsupported targets: `package-engine.mjs` and the smoke refuse with a reason; the binary refuses to dispatch. |
| ENG-02 Offline Pi turn, no network | Pass (Windows, packaged, owner host) | `pi_offline::eng02_offline_turn_finishes_and_stops_the_worker` via `engine-check.mjs pi --package`. The network probe records loopback-only calls plus its own canaries. Not run on Linux: CI has no Pi SDK. |
| ENG-03 Approval survives CLI loss; allow and deny | Pass (fixture: Windows, Linux; real write: Windows) | `process::eng03_allow_once_survives_client_death` and `process::eng03_deny_survives_client_death` (packaged binary in CI); `pi_offline::eng03_allow_once_valid_after_client_disconnect` and `pi_offline::eng03_deny_valid_after_client_disconnect` (packaged, owner host). |
| ENG-04 Lost reply, controller handoff, viewer cannot approve | Pass (Windows, Linux) | `process::eng04_abandoned_receipt_is_recoverable_after_takeover_and_eng12_grants_are_scoped` (packaged binary); reducer cases in `engine/core/tests/lifecycle.rs`. |
| ENG-05 Crash around dispatch and receipts | Pass (Windows, Linux) | `process::eng05_active_crash_is_unknown_and_recovery_does_not_redispatch` (packaged binary); `store` tests `child_process_crashes_and_exclusive_writer`, `crash_recovers_idle_live_writer_and_blocks_dispatch_and_successor` and `idle_worker_stop_request_is_durable_and_duplicate_intents_have_no_effect`. |
| ENG-06 Stop, late completion, unknown state | Pass (Windows, Linux) | `engine/runner/tests/supervision.rs`: `graceful_stop_observes_a_cancelled_outcome_and_exit`, `ignored_stop_escalates_without_inventing_an_outcome`, `late_completion_wins_without_erasing_stop_request` and `descendant_outlives_the_leader_but_not_the_tree_stop`; also `process::workers_are_limited_without_blocking_other_sessions_or_inventing_stop_outcomes` (packaged binary). |
| ENG-07 Cursor streams and access rejection | Pass (Windows, Linux) | `process::eng07_bad_frames_receive_codes_and_a_lost_reader_does_not_block_others` (packaged binary); `transport` poll tests `resumes_deduplicates_and_stops_at_a_gap` and `rejects_another_sessions_events_without_advancing`; `store` `read_grants_and_intent_conflicts_do_not_leak_or_write`. |
| ENG-08 Legacy desktop data untouched | Pass (Windows, Linux) | Smoke: state inside the desktop profile refused, disposable home byte-identical. `engine/cli/tests/desktop_profile.rs` (packaged binary). The engine shares no code path with the desktop app's own profile routes; the desktop E2E suite still covers those. |
| ENG-09 Invalid auth reports the real state | Pass (Windows, Linux) | `readiness_offline::eng09_invalid_auth_reports_both_routes_without_dispatch_or_secret_leakage` via `engine-check.mjs readiness --package` (fake CLIs only); `tests/engine-worker-doctor.test.ts`. |
| ENG-12 Two thin clients, grant-scoped | Pass (Windows, Linux) | `process::eng04_abandoned_receipt_is_recoverable_after_takeover_and_eng12_grants_are_scoped` (packaged binary). |
| ENG-13 Bot vs Job scope, successor linkage | Pass (Windows, Linux) | `process::eng13_workspace_handoff_requires_proven_idle_worker_stop` (packaged binary); `core` `a_job_successor_waits_for_its_writer_and_never_inherits_an_approval`. |
| ENG-10, ENG-11 Live providers | Not run | Owner-operated (S5). |
| ENG-14 vstack report binding | Not run | Later vstack slice. |

**Process and load bounds.**

- Workers are capped by `limits.max_workers` (1–16, default 2). A full engine fails dispatch instead of queuing (`process::workers_are_limited_without_blocking_other_sessions_or_inventing_stop_outcomes`).
- The mailbox holds at most 64 pending requests of up to 4 MiB each, and abandoned replies expire after 60 s (`transport` `queued_requests_are_fifo_and_bounded`, `abandoned_reply_expires_at_the_age_limit` and `read_stops_at_limit_after_file_grows`).
- Worker lines are capped at 4 MiB, and a blocked worker cannot grow the command queue (`runner` `oversized_unterminated_line_is_a_distinct_observation` and `blocked_stdin_cannot_block_stop_or_grow_the_queue`).
- The store refuses limits it cannot represent (`open_refuses_unrepresentable_configured_limits`).

These are bounds, not a load test: no throughput or latency target is claimed.

**Voxy transport** is not part of the pilot package and is not tested here.
