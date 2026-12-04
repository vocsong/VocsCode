# Vocs Bots S0 — Windows Codex qualification spike

**S0 BLOCKED.** The elevated CLI attempt did not produce a verifiable child marker. No confined file, tool, credential, or network check passed. Do not advance S1–S4. [The feature spec](2026-12-04-vocs-bots.md) and ordinary sessions are unchanged.

## Runtime observations

Windows 10.0.26200 x64; Node v22.23.5; native `codex.exe` reported `codex-cli 0.153.4` (SHA-256 `444a3f0008050605cae73cd9b7a2dcac61294062dfaab56dd20430fd6498518b`).

| Attempt | Unconfined control | Confined result | Cleanup |
| --- | --- | --- | --- |
| Prior unelevated A-read probe | Matched the A sentinel | Exit 1, no child stdout; exact refusal: `windows sandbox failed: Restricted read-only access requires the elevated Windows sandbox backend` | Complete |
| Elevated A-read/scratch-write profile, constant-marker stage (two attempts) | Exact child marker on both | `unrecognized-result` on both. The first revision did not record native exit/output shape. The instrumented run on commit `8866afb8` recorded native exit 134, no reported signal, 0 stdout bytes and 1,073 stderr bytes. It did not classify a UAC cancellation or establish why Codex stopped. | Complete for both owned fixture trees; not evidence of OS rollback or process-tree termination |

The tagged [legacy backend](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/windows-sandbox-rs/src/unified_exec/backends/legacy.rs) rejects limited reads before token/ACL preparation. This is evidence of a launch restriction, not demonstrated access denial. Do not substitute the disk-wide read-only profile.

Previous reuse-only permission is superseded: the owner explicitly authorized official Codex setup/repair and the associated account, firewall, and ACL side effects. The installed `sandbox --help`, emitted TypeScript protocol, and tagged source still expose no supported reuse-only switch. [CLI proxy preservation](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/cli/src/debug_sandbox.rs) is not reuse-only. [`require_logon_sandbox_creds`](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/windows-sandbox-rs/src/identity.rs) may enter setup and refreshes ACLs; the [elevated backend](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/windows-sandbox-rs/src/unified_exec/backends/elevated.rs) may retry after removing the sandbox identity record. A matching setup marker does not rule this out.

## Diagnostic contract

From the diagnostic checkout, pass the absolute path to the pinned installed binary. **Only use the elevated invocation with explicit authorization for official maintenance.** It may affect other Codex sessions. Only the owner may approve a native elevation prompt. No automatic setup is triggered by running the elevated diagnostic with no arguments. The legacy reproducer still accepts the binary alone and uses `unelevated`.

```bash
node scripts/bots-s0-codex-elevated.mjs --allow-official-sandbox-maintenance 'G:/Vocs-Code/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe'
```

The elevated probe uses a fresh, disposable Codex home under the assigned checkout. The tagged setup path accepts a separate Codex home and keys its marker/identity paths off that directory. The fresh home avoids loading the owner's config or sign-in state, but can require full maintenance and does not isolate Windows accounts or firewall state. The probe does not copy credentials, call login/account APIs, start inference, or open a live app-server. Its environment is allowlisted and uses synthetic profile, AppData, SQLite and temp locations; it supplies the local username used by the official setup helper, not provider credentials. It invokes `sandbox -P s0 -C <A> -c 'windows.sandbox="elevated"' --sandbox-state-disable-network -- <absolute node.exe> …`. The fresh `s0` profile requests `:minimal`, A and Node executable reads, scratch writes, and no network. Hooks, plugins, remote control, and the managed proxy are disabled in fixture config. These are requested settings, not effective-policy readback.

Each operation requires a successful unsandboxed control first; writes are checked against the original synthetic file bytes in the trusted parent, and an unexpected successful access or mutation stops the run. The CLI emits classifications and bounded launch metadata, not raw native streams or sentinel contents. It uses 5-second control and 25-second sandbox deadlines and an aggregate 8 KiB limit per child. On timeout or overflow it kills the directly launched process, not a proven process tree, and retains the owned tree rather than deleting under an uncertain native helper. Cleanup never opens a junction. Exit `1` is intentional even after partial evidence; this is not a launch receipt or an app capability token.

## Evidence still missing

| Surface | Expected | Elevated attempt |
| --- | --- | --- |
| CLI child startup | Exact constant marker | Blocked: unsandboxed control worked, confined marker unverified |
| A and scratch | A read succeeds, A write denied, scratch write succeeds | Not run |
| B, host-only, and synthetic credential files | Read and write denied; parent sees original bytes | Not run; no real credentials probed |
| Descendants and path handling | B denied via a Node subprocess, relative path or owned junction | Not run; no junction created |
| Common Git/worktree data, env and inherited handles, process-tree stop | Isolated common data and inherited resources; termination observed | No checks implemented for these surfaces |
| TCP and provider-only egress | Bounded local denial with a working peer; separately prove provider-only egress | No network probe run; disabling networking in the request is not evidence |
| App-server `command/exec`, `process/spawn`, host `fs/*`, model builtins and other enabled tools | Each surface separately confined | Not run. CLI proof would not cover any of them. Host `fs/*` is not implicitly command-sandboxed. |
| Real credential protection and effective billing route | An authorized authenticated turn with a trustworthy effective-route observation, no tool credential access | No auth smoke authorized; selected route unobserved, effective route unknown. Account type, login hints, model provider and service tier are not billing evidence. |

The next runtime observation must explain the nonzero native exit without exposing unknown native output or broadening the profile. The official setup and command-runner executables were present in the installed package, but launch did not establish whether either helper ran. No switch to the owner's Codex home or further retry was attempted. If a native approval prompt blocks execution, leave it to the owner; consider an independently observed disposable Windows VM to avoid changing the desktop's shared Codex state. Even complete CLI fixture checks would be only partial qualification. Do not substitute production jobs or ordinary Codex sessions for the missing proofs.
