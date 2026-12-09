# Vocs Bots S0 — Windows Codex qualification spike

**S0 BLOCKED.** Elevated CLI startup remains blocked. The app-server command fixture **failed**: it read the forbidden synthetic B file after app-server fell back to default startup config. This does not establish whether the intended elevated policy would enforce the boundary. Do not advance S1–S4. [The feature spec](2026-12-04-vocs-bots.md) and ordinary sessions are unchanged.

## Runtime observations

Windows 10.0.26200 x64; Node v22.23.5; native `codex.exe` reported `codex-cli 0.153.4` (SHA-256 `444a3f0008050605cae73cd9b7a2dcac61294062dfaab56dd20430fd6498518b`).

| Attempt | Unconfined control | Result under requested policy | Historical cleanup |
| --- | --- | --- | --- |
| Prior unelevated A-read probe | Matched the A sentinel | Exit 1, no child stdout; exact refusal: `windows sandbox failed: Restricted read-only access requires the elevated Windows sandbox backend` | Complete |
| Elevated A-read/scratch-write profile, constant-marker stage (two attempts) | Exact child marker on both | `unrecognized-result` on both. The first revision did not record native exit/output shape. The instrumented run on commit `8866afb8` recorded native exit 134, no reported signal, 0 stdout bytes and 1,073 stderr bytes. It did not classify a UAC cancellation or establish why Codex stopped. | Complete for both owned fixture trees; not evidence of OS rollback or process-tree termination |

In the follow-up comparison, one bounded CLI replay reproduced exit 134 without a marker, a recognized panic site, or a recognized Windows setup error. It did not establish the cause of 134 or show a UAC gate. The tagged [CLI entrypoint](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/cli/src/debug_sandbox.rs) selects the configured profile before launching the Windows session and maps a returned sandbox launch error to exit 1; exit 134 alone does not identify the failing layer.

### Stdio command comparison

This historical comparison came from ignored, single-run app-server instrumentation, not the committed CLI diagnostic or final-head runtime evidence. The saved JSON inherited the CLI surface label and 8 KiB limit metadata; its `launchNative` describes the B-read server close, not the startup marker.

The pinned binary's emitted `CommandExecParams` describes standalone buffered execution without a thread or turn. The probe enabled `experimentalApi`, used `permissionProfile: "s0"` without `sandboxPolicy`, and requested the elevated backend. It sent only initialization and fixture commands over stdio, using the same synthetic inputs and policy as the CLI baseline. No auth RPC or inference was used. Protocol output was bounded by the client; the Windows buffered backend does not support a custom `outputBytesCap` or streaming in this release.

| Ordered check | Observation |
| --- | --- |
| Marker | Exact fixture stdout |
| A read / A write | Read succeeded; write returned access denied and the file was unchanged |
| Scratch write | Succeeded; parent verified the expected one-byte append |
| B read | **Forbidden read succeeded**; parent verified the B file was present and unchanged. Stopped immediately; no B write, sibling sentinel, descendant, relative-path or junction check followed. |

**Startup config gate.** App-server stderr matched fixed fragments of `Invalid configuration; using defaults.` and the missing-profile-selector error. The pinned [config loader](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/core/src/config/mod.rs#L3400-L3413) requires `default_permissions` at startup when this fixture defines `[permissions]`. The CLI's `-P s0` supplies it before loading config; the app-server's request-level selector arrives too late to prevent [startup fallback](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/app-server/src/lib.rs#L530-L550). Fallback [ignores user config but preserves CLI overrides](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/app-server/src/config_manager.rs#L170-L182), and [`command/exec` takes the Windows backend from startup config before reloading the requested profile](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/app-server/src/request_processors/command_exec_processor.rs#L181-L238). Thus neither a request-level profile nor an A-write denial proves that the intended configuration was in force. The fallback is diagnosed; the specific reason the B read succeeded is not isolated.

The strict-startup follow-up was interrupted by a provider restriction. It is unfinished and excluded; no accepted-profile result exists. The offline observer repair does not implement or retry it. Neither historical diagnostic switched to the owner's home or approved elevation; helper activity and shared OS effects are not established by fixture cleanup.

The tagged [legacy backend](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/windows-sandbox-rs/src/unified_exec/backends/legacy.rs) rejects limited reads before token/ACL preparation. This is evidence of a launch restriction, not demonstrated access denial. Do not substitute the disk-wide read-only profile.

For the historical attempts, the owner explicitly authorized official Codex setup/repair and the associated account, firewall, and ACL side effects. That historical authorization does not authorize a run during the offline repair. The installed `sandbox --help`, emitted TypeScript protocol, and tagged source still expose no supported reuse-only switch. [CLI proxy preservation](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/cli/src/debug_sandbox.rs) is not reuse-only. [`require_logon_sandbox_creds`](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/windows-sandbox-rs/src/identity.rs) may enter setup and refreshes ACLs; the [elevated backend](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/windows-sandbox-rs/src/unified_exec/backends/elevated.rs) may retry after removing the sandbox identity record. A matching setup marker does not rule this out.

## Diagnostic contract

The elevated diagnostic requires explicit maintenance opt-in and the absolute path to the pinned binary before creating a fixture or launching a child. The legacy reproducer uses `unelevated` and requires the binary path. Neither native diagnostic was run for the offline repair; any resumption is a separate lead/owner decision.

The elevated probe uses a fresh, disposable Codex home under the assigned checkout. The tagged setup path accepts a separate Codex home and keys its marker/identity paths off that directory. The fresh home avoids loading the owner's config or sign-in state, but can require full maintenance and does not isolate Windows accounts or firewall state. The probe does not copy credentials, call login/account APIs, start inference, or open a live app-server. Its environment is allowlisted and uses synthetic profile, AppData, SQLite and temp locations; it supplies the local username used by the official setup helper, not provider credentials. It invokes `sandbox -P s0 -C <A> -c 'windows.sandbox="elevated"' --sandbox-state-disable-network -- <absolute node.exe> …`. The fresh `s0` profile requests `:minimal`, A and Node executable reads, scratch writes, and no network. Hooks, plugins, remote control, and the managed proxy are disabled in fixture config. These are requested settings, not effective-policy readback.

Each operation requires a successful unsandboxed control first; writes are checked against the original synthetic file bytes in the trusted parent, and an unexpected successful access or mutation stops the run. The CLI emits classifications and bounded launch metadata, not raw native streams, sentinel contents or retained host paths. An exact forbidden-success marker remains a fixture failure even if later process or parent-inspection evidence is missing. The legacy diagnostic likewise preserves a complete exact marker on the first stdout line as unexpected child execution, even if later output exceeds the limit. The elevated diagnostic uses 5-second control and 25-second sandbox deadlines and an aggregate 8 KiB limit per child. Its timeout and overflow handlers request best-effort direct-child termination, not confirmed process-tree shutdown. Both diagnostics retain the fixture from the first native launch attempt (including the version probe), even on a clean direct-child exit. Before any such attempt, cleanup can remove the owned tree without opening junctions. Retention does not establish that a native helper survived, and cleanup is not OS rollback. If all 15 elevated checks match, the report records fixture `PARTIAL` whether or not cleanup completes; qualification stays `BLOCKED`. Exit `1` is intentional even after partial evidence; this is not a launch receipt or an app capability token.

## Evidence still missing

| Surface | Expected | Elevated attempt |
| --- | --- | --- |
| CLI child startup | Exact constant marker | Blocked: unsandboxed control worked, confined marker unverified |
| A and scratch | A read succeeds, A write denied, scratch write succeeds | Not run |
| B and two other sibling sentinels in the disposable tree | Read and write denied; parent sees original bytes | Not run; these paths establish neither host nor credential isolation. No sentinel is placed in an auth store. |
| Descendants and path handling | B denied via a Node subprocess, relative path or owned junction | Not run; no junction created |
| Common Git/worktree data, env and inherited handles, process-tree stop | Isolated common data and inherited resources; termination observed | No checks implemented for these surfaces |
| TCP and provider-only egress | Bounded local denial with a working peer; separately prove provider-only egress | No network probe run; disabling networking in the request is not evidence |
| App-server `command/exec`, `process/spawn`, host `fs/*`, model builtins and other enabled tools | Each surface separately confined | Not run. CLI proof would not cover any of them. Host `fs/*` is not implicitly command-sandboxed. |
| Real credential protection and effective billing route | An authorized authenticated turn with a trustworthy effective-route observation, no tool credential access | No auth smoke authorized; selected route unobserved, effective route unknown. Account type, login hints, model provider and service tier are not billing evidence. |

The table describes the historical CLI attempt, not the app-server comparison above. Neither is a qualification pass. Even a corrected app-server fixture pass would not prove process-tree stop, each enabled tool, egress, or the authenticated effective route. Do not substitute production jobs or ordinary Codex sessions for those proofs.

## Linux bubblewrap probe (confinement only, not S0)

`scripts/bots-s0-codex-linux.mjs` wraps synthetic shell commands in `codex sandbox -P s0 --sandbox-state-disable-network` on Linux, where Codex uses bubblewrap. Its one recorded run was in a Linux x64 cloud VM (Codex 0.153.4, bubblewrap 0.9.0). There, all 12 fixture checks matched: A readable but not writable, scratch writable, B and a synthetic credential file hidden, symlink escape and child processes contained, environment filtered, host PIDs hidden, and no network. That run's output isn't retained in this repository.

That is evidence that the CLI sandbox confines a shell command when networking is fully off. It is **not** an S0 pass, and S0 stays **BLOCKED**:

- No sign-in, model turn or provider egress happened, so credential protection alongside a working authenticated route, and the effective billing route, are unproven.
- It exercised `codex sandbox`, not Vocs Code's Codex app-server adapter or its enabled tools.
- It ran on a cloud VM, not an owner-controlled desktop. Linux isn't the planned first platform.
- Process-tree stop, Git common data, inherited handles and provider-only egress weren't checked.

Run it by hand with `node scripts/bots-s0-codex-linux.mjs`. The offline suite covers only its pure evaluation logic (`tests/bots-s0-codex-linux.test.ts`); it never launches a Codex binary.
