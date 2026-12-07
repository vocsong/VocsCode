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

Offline baseline for S4: ENG-01 to ENG-09, ENG-12 and ENG-13. "Rust tests" run in `engine-core.yml` on `ubuntu-latest` and `windows-latest` (`node scripts/engine-check.mjs test`) against the `vocs-engine` binary built from the same commit as the package; the package job's smoke exercises the packaged artifact itself.

| Case | Status | Evidence |
| --- | --- | --- |
| ENG-01 Clean install, version, doctor | Pass (Windows, Linux) | `scripts/engine-smoke.mjs` on the packaged artifact in the `package` job; `manifest.json` lists the dependencies. Unsupported targets: `package-engine.mjs` and the smoke refuse with a reason; the binary refuses to dispatch. |
| ENG-02 Offline Pi turn, no network | Pass, opt-in | `engine/cli/tests/pi_offline` via `node scripts/engine-check.mjs pi` with the Pi SDK installed; the network probe records loopback-only calls and its own canaries. Runs on the owner's Windows host; it is ignored in CI, which has no Pi SDK. |
| ENG-03 Approval survives CLI loss; allow and deny | Pass | Fixture worker: `engine/cli/tests` (S2b). Real disposable write, allow and deny: `pi_offline` (S3c, opt-in). |
| ENG-04 Lost reply, controller handoff, viewer cannot approve | Pass | Rust tests: `engine/cli/tests` and `engine/core` reducer cases (S1a, S2b). |
| ENG-05 Crash around dispatch and receipts | Pass | Rust tests: `engine/store` fault injection and recovery fencing (S1b, S1c). |
| ENG-06 Stop, late completion, unknown state | Pass | Rust tests: `engine/runner/tests/supervision.rs` with a disposable descendant (S3b). |
| ENG-07 Cursor streams and access rejection | Pass | Rust tests: `engine/transport`, `engine/core` and `engine/cli/tests` (S2a, S2b). |
| ENG-08 Legacy desktop data untouched | Pass | Smoke: desktop-profile state refused, disposable home byte-identical. Rust tests: `engine/cli/tests/desktop_profile.rs`. The desktop app's own routes are unchanged by the engine and stay covered by its E2E suite. |
| ENG-09 Invalid auth reports the real state | Pass | `node scripts/engine-check.mjs readiness` with fake CLIs (S3d), and `tests/engine-worker-doctor.test.ts`. |
| ENG-12 Two thin clients, grant-scoped | Pass | Rust tests: `engine/cli/tests` contract cases (S2b). |
| ENG-13 Bot vs Job scope, successor linkage | Pass | Rust tests: `engine/core` reducer and `engine/cli/tests` (S1a, S2b). |
| ENG-10, ENG-11 Live providers | Not run | Owner-operated (S5). |
| ENG-14 vstack report binding | Not run | Later vstack slice. |

The fixture-worker cases run against the cargo-built binary, not the unpacked package: the package ships only the Node worker. Voxy transport is not part of the pilot package.
