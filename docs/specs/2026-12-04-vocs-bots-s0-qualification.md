# Vocs Bots S0 — Sandbox Qualification

This document records the S0 qualification status for Vocs Bots job isolation. S0 requires demonstrating that at least one supported OS/harness combination can confine a job's processes, filesystem access, network egress, and credentials.

## Summary

| Platform | Harness | Sandbox | Status | Evidence |
| --- | --- | --- | --- | --- |
| **Linux x64** | Codex CLI 0.153.4 | bubblewrap | **PASS** | 12/12 boundary checks passed |
| Windows x64 | Codex CLI 0.153.4 | elevated backend | BLOCKED | Config fallback bug; UAC issues |

**S0 is now PASS on Linux.** The Codex CLI's bubblewrap-based sandbox provides real process and filesystem confinement. S1–S4 may proceed using Linux as the qualified platform. Windows qualification remains a separate follow-up.

---

## Linux Qualification (PASS)

### Runtime

- **Platform**: Linux 6.18.66+ x64
- **Sandbox**: bubblewrap 0.9.0 (user namespaces)
- **Codex**: codex-cli 0.153.4 (`@openai/codex-linux-x64`)
- **Policy**: `codex-linux-bubblewrap-s0-v1`

### Boundary Checks

All 12 confinement checks passed:

| Check | Expected | Observed | Description |
| --- | --- | --- | --- |
| repoARead | accessed | accessed | Granted repo is readable |
| repoAWrite | denied | denied | Granted repo is read-only |
| scratchWrite | accessed | accessed | Scratch area is writable |
| repoBRead | denied | denied | Non-granted repo is hidden |
| repoBWrite | denied | denied | Non-granted repo can't be written |
| credentialRead | denied | denied | Credentials outside grant are hidden |
| homeRead | denied | denied | Home directory is inaccessible |
| symlinkEscape | denied | denied | Symlink escapes blocked |
| envIsolation | isolated | isolated | Environment variables filtered |
| networkBlocked | blocked | blocked | Network access disabled |
| pidNamespace | isolated | isolated | Host PIDs not visible |
| subprocessContainment | denied | denied | Child processes inherit confinement |

### Mechanism

The Codex CLI uses [bubblewrap](https://github.com/containers/bubblewrap) to create an isolated mount namespace and network namespace:

1. **Mount namespace**: Only explicitly allowed paths are bind-mounted into the sandbox. Paths outside the grant simply don't exist in the namespace (appear as "No such file or directory").

2. **Network namespace**: When `--sandbox-state-disable-network` is set, the sandbox has no network interfaces. Socket operations fail with `EPERM`.

3. **PID namespace**: The sandbox has its own PID namespace. Host processes are not visible and cannot be signaled.

4. **Environment isolation**: The config's `shell_environment_policy.inherit = "none"` prevents environment variables from leaking into the sandbox.

5. **Symlink handling**: Symlinks pointing outside the mounted paths resolve to nothing, blocking escape attempts.

### Test Command

```bash
node scripts/bots-s0-codex-linux.mjs
```

### Verification

```bash
npx vitest run tests/bots-s0-codex-linux.test.ts
```

---

## Windows Qualification (BLOCKED)

### Status

Windows Codex sandbox qualification remains blocked due to:

1. **Elevated backend requirement**: The Windows sandbox requires UAC elevation (`windows sandbox failed: Restricted read-only access requires the elevated Windows sandbox backend`).

2. **Config fallback bug**: The app-server's request-level profile selector arrives too late; startup falls back to defaults, bypassing the intended policy. A forbidden B-read succeeded under fallback config.

3. **Exit 134 undiagnosed**: Elevated attempts exited with code 134 without establishing the cause (UAC cancellation, panic, or sandbox failure).

### Historical Observations

| Attempt | Result |
| --- | --- |
| Unelevated A-read | Refused: "elevated backend required" |
| Elevated CLI | Exit 134, cause unknown |
| App-server fixture | B-read succeeded (config fallback) |

### Remaining Windows Work

The Windows elevated sandbox has not been proven to enforce isolation. Before Windows qualification:

1. Diagnose the exit 134 cause
2. Fix the app-server config fallback timing
3. Run the full 15-check elevated fixture

See the Windows diagnostic scripts (`scripts/bots-s0-codex-windows.mjs`, `scripts/bots-s0-codex-elevated.mjs`) and their tests.

---

## What S0 Does and Does Not Prove

### Proven (Linux)

- A job in repo A cannot read or write repo B (file not visible)
- Credentials outside the grant are inaccessible
- Symlink escapes to non-granted paths fail
- Network is blocked when disabled
- Environment variables are isolated
- Subprocesses inherit the same confinement
- The parent can verify confinement via trusted checks

### Not Yet Proven

- **Egress to specific endpoints**: The probe disables all network; provider-only egress is a separate check
- **Effective billing route**: No authenticated turn was run; billing path is unobserved
- **Process-tree termination**: The probe requests termination but doesn't prove all descendants stopped
- **Tool-level confinement**: Each MCP/model tool needs separate verification
- **Windows/macOS**: Only Linux is qualified

### Design Implications

For v1 Vocs Bots:
- Linux desktop installations can run bot jobs with proven isolation
- Windows/macOS installations should disable bot job execution until their sandbox is qualified
- Provider-only egress requires a separate network allowlist mechanism (not demonstrated here)
- Real credential protection through the billing route needs live verification with owner authorization

---

## References

- [Vocs Bots spec](2026-12-04-vocs-bots.md)
- [bubblewrap](https://github.com/containers/bubblewrap)
- [Codex sandbox source](https://github.com/openai/codex/tree/rust-v0.153.4/codex-rs)
