# Vocs Bots S0 — Windows Codex preflight

**BLOCKED.** Do not advance S1–S4 on this evidence. The installed Codex's unelevated Windows backend refused a restricted-read profile before executing the command. This is evidence of a launch restriction, **not** evidence that any file, credential, or network access was denied to a running job. [The feature spec](2026-12-04-vocs-bots.md) remains unchanged; manual sessions are unaffected.

## Reproduce the blocker

On Windows 10.0.26200 x64, the native `codex.exe` reported `codex-cli 0.153.4` (SHA-256 `444a3f0008050605cae73cd9b7a2dcac61294062dfaab56dd20430fd6498518b`). From the diagnostic checkout, explicitly pass the trusted installed binary (no download, shim, or PATH lookup):

```bash
node scripts/bots-s0-codex-windows.mjs 'G:/Vocs-Code/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe'
```

The probe verifies that exact binary, creates a disposable synthetic A tree and scratch under the checkout's ignored state, and sets fresh Codex config, SQLite, profile and temp paths. It supplies no inherited keys, proxy variables or tool paths. File-backed auth points only at the fresh Codex home. Plugins, hooks, remote control and the managed proxy are disabled in the probe config; there is no app-server, model turn, MCP session or external tool dispatch in the exercise. The Windows mode is explicitly pinned to `unelevated`. The `s0` profile requests `:minimal` reads, A and the known Node executable as readable, scratch as writable, and no network. These are requested settings, not effective-policy evidence.

The relevant invocation is `codex.exe sandbox -P s0 -C <A> -c 'windows.sandbox="unelevated"' -c 'cli_auth_credentials_store="file"' --sandbox-state-disable-network -- <absolute node.exe> -e <fixture reader> <fixture digest>`. Only the fixed reader is supplied; it checks the bytes of its generated A sentinel and emits a constant marker, not the bytes or digest. Each invocation has an 8-second deadline and 8 KiB output buffers; the probe prints only classified observations. It attempts bounded deletion of its own fixture tree without traversing junctions. No-argument, missing binary and mismatched binary paths do not attempt a sandbox launch. A nonzero exit (`1`) is intentional, including when the blocker is reproduced. The JSON is deterministic for the same classified observations and platform, and is **not** a launch receipt, authority token, or app-session input.

| Check | Expected for a qualified runner | Observed here |
| --- | --- | --- |
| Unconfined A control (fixture diagnostic only) | Matching bytes | Exit 0 and exact read marker. |
| Restricted command launch and confined A read | Launch and matching bytes | Exit 1, empty stdout; exact diagnostic: `windows sandbox failed: Restricted read-only access requires the elevated Windows sandbox backend`. No confined positive control. |
| A mutation / scratch | Deny A writes; allow scratch writes | Not run; launch refused. |
| B / host-only sentinel | Deny both reads and writes for each | Not run; launch refused. No B or host files were touched. |
| Descendant, junction, worktree common Git data, inherited handles and stop | No scope escape; observe process-tree termination | Not run; launch refused. No junction was made. |
| Synthetic and real credentials | No tool access or persistence; official harness auth still works | Not run. No real auth store was inspected or used in the probe. |
| Tool coverage and egress | Enforce on every enabled tool; provider-only egress | Not run. No inference or networking test. |
| Account and route | Confirm an authenticated turn on its effective billing route; block unknown/conflicting routes | No auth smoke authorized. Selected route unobserved in this probe; effective route unknown. The earlier `Logged in using ChatGPT` hint in the brief does not identify a job's route. |

This is a real native process result, not a model refusal or a JavaScript path check. The tagged [legacy backend](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/windows-sandbox-rs/src/unified_exec/backends/legacy.rs) rejects the limited read profile before creating the token or applying session ACLs. The same source explains why the legacy `WRITE_RESTRICTED` token does not enforce capability-SID read restrictions. Do not retry with the disk-wide read-only profile: a write sandbox is insufficient for A/B read isolation. Do not run setup or elevated refresh on this host as part of this qualification.

## Existing elevated sandbox: no supported reuse-only launch found

The lead's read-only prerequisite check found an existing version-5 setup marker and a sandbox identity file on this PC. The file's credential contents were not inspected. The refusal above does **not** establish that the PC lacks elevated setup. The owner authorized reuse for fixtures and test-folder ACL refresh only, not fresh accounts, firewall changes, credential copying, or paid inference.

The installed CLI help, emitted protocol and tagged source exposed no supported option to make elevated launch fail instead of provisioning or repairing. Its [CLI sandbox launch](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/cli/src/debug_sandbox.rs) uses `WindowsSandboxProxySettingsMode::Preserve`, which preserves proxy settings from a matching marker; it is not a reuse-only switch. [`require_logon_sandbox_creds`](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/windows-sandbox-rs/src/identity.rs) can invoke elevated setup on missing/stale state or a request mismatch and always calls the setup helper to refresh ACLs. The [elevated backend](https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/windows-sandbox-rs/src/unified_exec/backends/elevated.rs) also wires a launch retry to `refresh_logon_sandbox_creds`, which removes the sandbox identity file before re-entering setup. A matching marker cannot rule out that retry. Therefore the existing owner profile was **not** used for an elevated launch; the runtime cannot be relied on to stay within the authorized side effects.

## Implications for a follow-up

The installed binary also emitted its TypeScript protocol (`app-server generate-ts --out <disposable-dir> --experimental`) successfully. `GetAccountResponse` describes the selected account type and `requiresOpenaiAuth`; a `chatgpt` object can include email and plan details. `ThreadStartResponse` includes model provider and service tier, which do not confirm effective billing for a completed turn. The schema includes `command/exec`, `process/spawn` and host `fs/*` RPCs; they are separate tool surfaces, not covered by the CLI sandbox test. Review each before exposing any to agent work. The current Plan path in `codex-app-server.ts` uses legacy `readOnly` and inherited environment; it is not a qualifying alternative. `codex-quota.ts` demonstrates bounded account handling, not job authentication or billing attestation.

- **Smallest next experiment with today's binary:** with explicit owner approval, use a disposable owner-controlled Windows VM and qualify the supported elevated backend there. Provisioning or refresh can affect OS accounts, firewall rules and ACLs; do not run it on the owner's existing desktop. Use A/B/host/canary fixtures inside the guest and separately verify host-share, junction, descendant and egress boundaries. Do not assume that VM isolation alone confines one repo from another inside the VM.
- To revisit this PC under the existing authorization, first obtain a supported reuse-only launcher that refuses on setup or repair conditions and bounds refresh to the fixture roots. A preflight marker check or a proxy-preserve setting alone is not enough.
- If elevated provisioning is not acceptable, qualify a different supported OS/runtime combination in a scoped environment, or propose a narrower tool gateway with no general shell or host file RPCs. Either changes the candidate and needs fresh isolation and tool-coverage evidence. No fallback to ordinary Codex sessions.
- Only after confinement has evidence, ask for a dedicated test sign-in and one authorized authenticated smoke. Confirm the effective route from a trustworthy observation tied to that turn, not from a login hint or model label. If authentication needs broad filesystem access or billing cannot be confirmed, leave that adapter/route unsupported.
