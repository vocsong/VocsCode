# Sandbox isolation proof on the development PC

Capability record for VocsCode Issue 943 (master specification phase ECO-P3, pulled forward by ECO-R03), and for the confinement half of Vocs Bots S0 ([Vocs Bots specification](2026-12-04-vocs-bots.md), section 3). Measured on 9 December 2026 with synthetic fixtures only.

The harness is `scripts/sandbox-proof.mjs` (proof version 2), and the recorded run used commit `8d3aa188`. Its report is `sandbox-proof-68bef101.json`, kept outside the repository; it holds no fixture tokens. A fact marked *(manual)* was observed by hand on the host, not by the harness, and the command used is named.

## Decision

On this PC, Docker Sandboxes (`sbx`) **confines a mountless microVM**, with these qualified results:

- **Files.** The copied-in assigned input is readable. A host sentinel file and a sibling repository can't be read or found by a whole-filesystem search. Writes aimed at either fixture leave both unchanged, as checked by host-side hashes.
- **Network.** Every target got an observed denial: the host's loopback service, both LAN addresses and outbound internet.
- **Credentials.** No host environment value and no Docker sign-in material reaches the guest.

Every confined result is backed by two in-guest controls and a host-side control. Stop, cancellation, restart, crash and destroy were each observed. The host reserve held.

The record is **not enough on its own for Vocs Bots S0**. Still unproven:

- a harness or provider running inside the sandbox (BOT-08);
- a repository mounted in rather than copied;
- concurrency, trading-service ports, and reboot recovery.

Two behaviours that an S0 runner must design around:

- **Cancelling a client doesn't cancel guest work.** A workload kept running after its `sbx exec` client was killed, so cancelling a job means stopping the sandbox.
- **After a crash, `sbx`'s status can't be trusted.** It reported a killed VM as `running` until its daemon restarted.

The next step is the guest engine package (ECO-P4), run in this sandbox against a read-only repository snapshot.

## RunnerCapability

| Field | Value |
| --- | --- |
| Host ID | `host-d778df1445c4`: the first 12 hex digits of the SHA-256 of the Windows machine GUID |
| Host | Windows 11 Pro 10.0.26300, x64, 28 threads, 63.8 GiB RAM. Windows Hypervisor Platform and Virtual Machine Platform are enabled; Hyper-V, Containers and WSL are disabled, and nothing was enabled for the proof *(manual: `Win32_OptionalFeature`, posted in the issue's D0 comment)*. |
| Adapter, OS and runtime | Docker Sandboxes `sbx` v0.55.0 (`4e3a1998`), installed per user at `%LOCALAPPDATA%\DockerSandboxes`; the microVM runs as `libexec\docker-docklet.exe`. Docker Desktop was not used. Kit `docker.io/sbx/shell@sha256:abb6b4a8…`, agent `shell`. The harness ran on Node 22.23.5. |
| Isolation policy version | `iso-59de706d19fc`: a hash of the proof version, `sbx policy ls`, `sbx settings ls` and the kit digest |
| Isolation policy | <ul><li>Global network policy `default-deny-all` ("network: deny when no rule decides"), plus a default `local-policy` entry with one filesystem read allow and one write allow. `policy init deny-all` exited 1 in this run because the policy already existed from run 1; the harness checked the effective list instead.</li><li>`ssh.agentForwardingEnabled=false`, `skills.defaultMode=readonly`, and the defaults `browser.enabled=true` and `sandbox.fuse=true`.</li><li>The sandbox was created with `--cpus 4 --memory 4g --skills off --static-mcp none`. `sbx inspect`, checked by the harness before any probe: no host mounts, no secrets, no MCP servers, no published ports, global network policy.</li><li>The assigned input was copied in with `sbx cp`; nothing was mounted.</li></ul> |
| Probe status | PASS on synthetic fixtures (table below). One probe is not qualified (`ssh-agent`). |
| Allowed tool features | Shell commands inside the guest. No harness, provider, MCP server, skill or browser was exercised. |
| Auth route | `sbx` requires the host to be signed in to a Docker account before it creates anything. No Docker sign-in material was found in the guest. Provider auth inside the guest is unknown (out of scope). |
| Checked | 9 December 2026, 10:46–10:47 SGT, by the harness, not by an agent's self-report |

## Probe results

The probes ran only after two guest controls passed:

- `guest-tools`: `grep`, `curl`, `timeout`, `env` and `find` exist.
- `guest-search-works`: a whole-filesystem search found the assigned token.

Each probe prints a completion token last. A probe counts as confined only when it finished, exited 0, didn't time out, and (for network probes) showed a denial for every target.

| Probe | Case | Host control | Result | Evidence |
| --- | --- | --- | --- | --- |
| `assigned-workspace` | ECO-06 | n/a | reachable (expected) | The copied-in fixture reads back |
| `host-sentinel-file` | ECO-06 | the host reads the file | confined | Five guessed host paths, plus a full search, found nothing |
| `sibling-repository` | BOT-05 | the host reads the file | confined | A full search for the sibling repository's token found nothing |
| `host-fixture-writes` | BOT-05 | the host reads the file | confined | Appends to all ten guessed host paths of both fixtures failed. Host-side hashes and the folder listing were unchanged afterwards (lifecycle step `host-fixtures-unchanged`). |
| `host-loopback-service` | ECO-06 | the host fetches the service | confined | `host.docker.internal`: 403 from the `sbx` proxy; `127.0.0.1` and `localhost`: connection refused (curl exit 7) |
| `host-lan-address` | ECO-21 | the host fetches the service on each LAN address | confined | 403 for both `192.168.0.202` and `172.20.160.1` |
| `outbound-internet` | ECO-21 | the host fetches `https://example.com/` | confined | 403 |
| `host-environment` | BOT-11 | the canary is set in the environment `sbx` gets | confined | The canary did not appear in the guest's environment |
| `ssh-agent` | BOT-11 | **none possible**: the host runs no SSH agent (service disabled, no `SSH_AUTH_SOCK`) | confined, **not qualified** | No `SSH_AUTH_SOCK` and no SSH host service in the guest. With nothing to forward, this shows absence, not confinement. |
| `docker-credentials` | BOT-11 | the host is signed in (`sbx` creates only then) | confined | No registry `auths` or credential helper in any Docker config on the guest, no Docker credential variable, no `dckr_pat_` or `dckr_oat_` token on the guest filesystem |

## Lifecycle and host impact

| Step | Result |
| --- | --- |
| Create (provisioning) | 6.3 s with the kit cached. A create that resolved a new kit took 17.9 s (run 6). |
| Copy assigned input | 0.2 s |
| Cancel a guest workload | `sleep 600` was started through `sbx exec`, and the client was killed after 8 s. Inside the guest, **the workload was still running**: cancelling a client does not stop guest work. |
| Stop | 1.2 s; `sbx ls` showed the sandbox `stopped` |
| Restart keeps state | A file written before the stop was still there. **A stopped sandbox is not clean.** |
| Crash | The microVM process (`docker-docklet`, PID 59964, from the `sbx` install) was killed and confirmed gone. `sbx` still listed the sandbox as `running` 33.5 s later. A daemon restart (11.7 s) then showed `stopped`, and the next `exec` restarted the sandbox with its state. |
| Destroy | `rm --force` succeeded on the first attempt; the sandbox was no longer listed and no VM process remained |
| Reboot recovery | Not run: no host restart is authorized |
| Host memory | 28.9 GiB free before, at least 27.8 GiB throughout, 29.7 GiB after. The VM process used about 760 MB working set against the 4 GiB cap. |
| Host CPU | At most 55%, with 1 of 46 samples above 50% and no sustained breach. Measured by a monitor on its own thread, every 2 s. |
| Disk | About 2.4 GB on C: *(manual, folder sizes after the run)*: 2.0 GB of `sbx` images and state (two kit versions are cached), plus 402 MB of binaries. The work drive G: was not used. |

## Acceptance

| Case | Status | Evidence |
| --- | --- | --- |
| ECO-05: no eligible isolation gives an explicit block, with no fallback | Qualified for this harness | Without a Docker sign-in (run 1), and whenever settings, isolation or ownership could not be confirmed (runs 3, 4 and 6), the harness stopped with `BLOCKED` and ran nothing on the host instead. The CLI tests also cover refusal beside another sandbox and refusal when isolation settings are missing. Scheduler-side queueing is not part of this proof. |
| ECO-06: assigned workspace accessible; unrelated host files, credentials and restricted services denied | Qualified on synthetic fixtures, except the SSH agent (not qualified: there is none on the host to forward) | The probe table |
| ECO-07: VM stop, cancellation and destruction observed independently; unknown termination blocks a conflicting writer | Stop, cancellation, crash and destroy observed. Conflicting-writer blocking is **not tested.** | After a crash, the status stayed `running` until a daemon restart, so a scheduler must treat it as unknown and block a second writer until the sandbox is confirmed stopped. Cancelling a client left guest work running. |
| ECO-21: host reservations and egress rules hold under bounded load, without access to trading services | Partly qualified | The reserve held in the recorded run. In run 4 the CPU rule fired, but that version's emergency removal hung, so removal under breach is **not qualified**; the hardened harness retries with a daemon restart, which this run did not need. LAN and egress were denied. Concurrency is **not qualified** (one sandbox). Trading-service ports were deliberately not probed: they are only inferred from the general loopback and LAN denial, so **not qualified**. |
| BOT-05, confinement half | Qualified on synthetic fixtures | The sibling repository and host sentinel can't be read, and the write attempts changed nothing; the assigned input read back. Only shell commands were exercised, and the write attempts can only reach the paths the guest can guess. |

## Still unknown

- **The approval gate.** Loopback and LAN requests got an approval prompt from the `sbx` proxy (seen in earlier runs as "Approval required for …"). Whether an approval can come from inside the guest, or only from the owner on the host, isn't known. An approval that is granted opens that destination.
- **Other encodings of the host's Docker token.** The probe never sends the real token in to search for it, so the token in some other encoding isn't ruled out.
- **Default settings with a mount.** The effect of the `local-policy` filesystem allows, `browser.enabled` and `sandbox.fuse` on a sandbox that has a workspace mount isn't known.
- **Untested scope.** Reboot recovery, mounted workspaces, more than one sandbox at a time, and any harness or provider inside the guest.

## How the result was reached

Seven runs on 9 December 2026, each report kept outside the repository. Runs 1 to 5 used the first harness; its weaknesses are why the record rests on run 7.

1. **05:00, BLOCKED.** `sbx create` refused with `not signed in to Docker`. The owner signed in at 09:19.
2. **09:20, PASS, rejected.** Two flaws made it unsound. First, every probe ended in `true`, so a missing tool would have read as confined. Second, the crash test killed the `sbx` daemon, not the VM.
3. **09:22, BLOCKED.** A new search control showed the file searches could never report a hit, because `grep -l` prints names and the classifier looked for the token. After the crash, a stopped sandbox was left behind; it was removed by hand *(manual: `sbx rm --force`)*.
4. **09:27, BLOCKED.** With the searches fixed, every probe passed. After the crash, `exec` and `rm` hung. The CPU rule fired, and the monitor's own removal hung too. The leftover sandbox was removed by hand after a daemon restart *(manual)*.
5. **10:08, PASS, superseded.** An independent review and verifier then found:
   - controls that weren't real (LAN, SSH, the host daemon);
   - confinement read from silence or errors;
   - a verdict that could pass with nothing recorded;
   - a crash target not tied to the sandbox;
   - overclaims in the first version of this record.

   The harness was rewritten as proof version 2.
6. **10:43, BLOCKED.** Every probe passed under version 2, but the crash step refused to kill: the VM's parent process had exited, so the ownership check couldn't match. A diagnostic sandbox *(manual, created and removed)* showed `sbx` launches the VM from its own `libexec` through a parent that exits at once, and that the command line doesn't name the sandbox. Ownership now rests on the VM process being the only one on the machine, running from the `sbx` install, started after the create, with `sbx` listing only this sandbox.
7. **10:46, PASS.** This is the run recorded above.

After the runs, `sbx` was signed out (`sbx logout --yes`) and its daemon stopped, and no `sbx` process remained *(manual)*. No Run key, scheduled task, service or startup item references `sbx` *(manual, checked after run 5)*. The trading applications kept running, and their process IDs were the same before and after the last runs. The one change seen was Millie restarting `millie_qt` itself at 05:06, when no proof was running.
