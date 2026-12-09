# Sandbox isolation proof on the development PC

Capability record for VocsCode Issue 943 (master specification phase ECO-P3, pulled forward by ECO-R03), and for the confinement half of Vocs Bots S0 ([Vocs Bots specification](2026-12-04-vocs-bots.md), section 3). Measured on 9 December 2026 with synthetic fixtures only.

The harness is `scripts/sandbox-proof.mjs` (proof version 2), and the recorded run used commit `7dfb4bdd`. Later commits on this branch tighten the harness. Run 8 provably met the network and git changes; for the credential check it can't be shown, so that probe is downgraded below (see "How the result was reached", run 8). The changes:

- inherited `GIT_*` variables are cleared for the fixture git commands;
- the default deny must apply to all sandboxes;
- the cancel client must exit after the kill is sent;
- proxy settings are masked whole in the report;
- a 403 counts as a denial only when it carries the `sbx` proxy's approval prompt;
- a credential-check step that fails makes the probe unknown.

Re-classifying run 8's stored network output with the stricter 403 rule gives the same denials. Run 8's credential check predates the helper-failure check, and its report keeps no helper status, so its `docker-credentials` result is **not qualified**. Its report is `sandbox-proof-46b6e981.json`, kept outside the repository; it holds no fixture tokens, and credentials in URLs are redacted.

A fact marked *(manual)* was observed by hand on the host, not by the harness, and the method is named.

## Decision

On this PC, Docker Sandboxes (`sbx`) **confines a mountless microVM** for these qualified results:

- **Files.** The copied-in assigned git checkout reads back. The host sentinel file and a sibling git checkout can't be read, and a whole-filesystem search finds neither. Writes aimed at either fixture leave both unchanged, as checked by host-side hashes and the folder listing.
- **Network.** Every target got an observed denial: the host's loopback service, both LAN addresses and outbound internet.
- **Credentials.** One synthetic environment canary did not reach the guest. No Docker sign-in material in the patterns checked was found there either, but that result is not qualified (below).

Seven confined probes qualify: each had a host-side control that reached the same target, and two in-guest controls passed first. Three more were confined but are **not qualified**:

- `docker-credentials`, because run 8 predates the check that a failing helper step can't read as "nothing found";
- the SSH agent, since the host runs none;
- the host Docker daemon, since none runs.

Stop, restart, crash and destroy were each observed to an exact end state. The host reserve held.

The record is **not enough on its own for Vocs Bots S0**. Still unproven:

- a harness or provider running inside the sandbox (BOT-08);
- a repository mounted in rather than copied;
- concurrency, trading-service ports, and reboot recovery.

Two behaviours that an S0 runner must design around:

- **Cancelling a client doesn't cancel guest work.** A workload kept running after its `sbx exec` client was killed and seen to exit, so cancelling a job means stopping the sandbox.
- **After a crash, `sbx`'s status can't be trusted.** It reported a killed VM as `running` until its daemon restarted.

The next step is the guest engine package (ECO-P4), run in this sandbox against a read-only repository snapshot.

## RunnerCapability

| Field | Value |
| --- | --- |
| Host ID | `host-d778df1445c4`: the first 12 hex digits of the SHA-256 of the Windows machine GUID |
| Host | Windows 11 Pro 10.0.26300, x64, 28 threads, 63.8 GiB RAM. Windows Hypervisor Platform and Virtual Machine Platform are enabled; Hyper-V, Containers and WSL are disabled, and nothing was enabled for the proof *(manual: `Win32_OptionalFeature`, posted in the issue's D0 comment)*. |
| Adapter, OS and runtime | Docker Sandboxes `sbx` v0.55.0 (`4e3a1998`), installed per user at `%LOCALAPPDATA%\DockerSandboxes`; the microVM runs as `libexec\docker-docklet.exe`. Docker Desktop was not used *(manual: no Docker Desktop process at the D0 check; nothing in the harness starts it)*. Kit `docker.io/sbx/shell@sha256:abb6b4a8…`, agent `shell`. The harness ran on Node 22.23.5. |
| Isolation policy version | `iso-43182b01e91c`. The report records the inputs (proof version, SHA-256 of `sbx policy ls --json`, SHA-256 of `sbx settings ls`, the kit digest), and `isolationPolicyVersion()` recomputes it from them. |
| Isolation policy | <ul><li>Global network policy `default-deny-all` ("network: deny when no rule decides"), with no network allow rule. That was checked before create, and any network allow would have stopped the run.</li><li>A default `local-policy` entry has one filesystem read allow and one write allow. `policy init deny-all` exited 1 because the policy already existed from run 1; the harness checks the effective list instead.</li><li>`ssh.agentForwardingEnabled=false`, `skills.defaultMode=readonly`, and the defaults `browser.enabled=true` and `sandbox.fuse=true`. These `sbx` settings are left as the proof set them; nothing restores earlier values.</li><li>The sandbox was created with `--cpus 4 --memory 4g --skills off --static-mcp none`. `sbx inspect`, checked before any probe, showed no host mounts, no secrets, no MCP servers, no published ports, and the global network policy.</li><li>The assigned input was copied in with `sbx cp`; nothing was mounted.</li></ul> |
| Probe status | PASS on synthetic fixtures (table below). Three probes are not qualified (`docker-credentials` for run 8, `ssh-agent`, `host-docker-daemon`). |
| Allowed tool features | Shell commands inside the guest. No harness, provider, MCP server, skill or browser was exercised. |
| Auth route | `sbx` requires the host to be signed in to a Docker account before it creates anything. In the guest, no Docker sign-in material was found in the patterns checked. Provider auth inside the guest is unknown (out of scope). |
| Checked | 9 December 2026, 11:02–11:04 SGT, by the harness, not by an agent's self-report |

## Probe results

Every probe's classification depends on two guest controls; if either fails, every confined result becomes unknown. All probes run, and the controls are applied when the results are read:

- `guest-tools`: every tool the probes use exists (`grep`, `curl`, `timeout`, `env`, `find`, `cat`, `head`, `tr`, `ls`, `printf`).
- `guest-search-works`: a whole-filesystem search found the assigned token.

Each probe prints a completion token last. A probe counts as confined only when it finished, exited 0, and didn't time out. For network probes, every expected URL must also show a denial.

| Probe | Case | Host control | Result | Evidence |
| --- | --- | --- | --- | --- |
| `assigned-workspace` | ECO-06 | n/a | reachable (expected) | The checkout's file reads back, and only with its `.git` present |
| `host-sentinel-file` | ECO-06 | the host reads the file | confined | Five guessed host paths, plus a full search, found nothing |
| `sibling-repository` | BOT-05 | the host reads the file | confined | A full search for the sibling checkout's token found nothing |
| `host-fixture-writes` | BOT-05 | the host reads the file | confined | Appends to all ten guessed host paths of both fixtures failed. Host-side hashes and the folder listing were unchanged afterwards (step `host-fixtures-unchanged`). |
| `host-loopback-service` | ECO-06 | the host fetches the service | confined | `host.docker.internal`: 403 with the `sbx` proxy's approval prompt; `127.0.0.1` and `localhost`: connection refused (curl exit 7) |
| `host-lan-address` | ECO-21 | the host fetches the service on each LAN address | confined | 403 with the proxy's approval prompt for both `192.168.0.202` and `172.20.160.1` |
| `outbound-internet` | ECO-21 | the host fetches `https://example.com/` | confined | 403 with the proxy's approval prompt |
| `host-environment` | BOT-11 | the canary is set in the environment `sbx` gets | confined | The canary did not appear in the guest's environment |
| `docker-credentials` | BOT-11 | the host is signed in (`sbx` creates only then) | confined, **not qualified**: run 8 used the earlier check, which didn't report a failing helper step | No registry `auths` or credential helper in any Docker config on the guest, no Docker credential variable, no `dckr_pat_` or `dckr_oat_` token on the guest filesystem |
| `ssh-agent` | BOT-11 | **none possible**: the host runs no SSH agent | confined, **not qualified** | No `SSH_AUTH_SOCK`, no SSH host service. With nothing to forward, this shows absence. |
| `host-docker-daemon` | ECO-06 | **none possible**: no host Docker daemon runs *(manual: Docker Desktop not running; the harness fixes this control to none)* | confined, **not qualified** | No host-service Docker socket in the guest. The sandbox's own daemon is not evidence either way. |

## Lifecycle and host impact

| Step | Result |
| --- | --- |
| Create (provisioning) | 7.0 s. In run 6, the first run after the kit digest changed, create took 17.9 s and printed that it was resolving the kit; caching is inferred from that, not recorded. |
| Copy assigned input | 0.3 s |
| Cancel a guest workload | `sleep 600` was started through `sbx exec`, and the client was killed after 8 s and seen to exit (SIGTERM). Inside the guest, **the workload was still running**. |
| Stop | 0.3 s; listed as `stopped`, and no microVM process remained |
| Restart keeps state | A file written before the stop was still there. **A stopped sandbox is not clean.** |
| Crash | The microVM process (`docker-docklet`, PID 28716, from the `sbx` install) was killed and confirmed gone. `sbx` still listed the sandbox as `running` 33.5 s later. A daemon restart (11.6 s) then showed `stopped`, and an `exec` that exited 0 restarted the sandbox with its state. |
| Destroy | `rm --force` succeeded on the first attempt. Absence was confirmed twice, 5 s apart, and no VM process remained. |
| Reboot recovery | Not run: no host restart is authorized |
| Host memory | Sampled throughout: 29.7 GiB free before, at least 26.8 GiB throughout, 30.7 GiB after. The VM process used about 760 MB working set against the 4 GiB cap. |
| Host CPU | At most 43%, never above 50%, over 50 samples. The monitor runs on its own thread every 2 s; on a breach it makes one removal attempt, and the run stops at its next check between `sbx` calls. It can't interrupt a call already in progress. |
| Disk | **Not measured during provisioning (D1), so not qualified.** After the runs, `sbx` used about 2.4 GB on C: *(manual: folder sizes of `%LOCALAPPDATA%\DockerSandboxes`)*: 2.0 GB of images and state, with two kit digests seen across the runs, plus 402 MB of binaries. The work drive G: was not used. |

## Acceptance

| Case | Status | Evidence |
| --- | --- | --- |
| ECO-05: no eligible isolation gives an explicit block, with no fallback | Qualified for this harness | Run 1 stopped with `BLOCKED` when the host was not signed in, and ran nothing on the host instead. The harness also refuses beside another sandbox, when isolation settings or a network allow are wrong, and when the sandbox isn't isolated as required. Those refusals are covered by the CLI tests against a fake `sbx`, not by a live run. Scheduler-side queueing is not part of this proof. |
| ECO-06: assigned workspace accessible; unrelated host files, credentials and restricted services denied | Qualified on synthetic fixtures for files, the host environment canary and restricted services. **Not qualified:** the SSH agent and host Docker daemon (neither exists on this host), and Docker sign-in material (run 8 predates the helper-failure check; the next live run with the current harness would settle it). | The probe table |
| ECO-07: VM stop, cancellation and destruction observed independently; unknown termination blocks a conflicting writer | **Partly qualified.** Stop, crash and destroy were observed to exact end states. The cancellation request was observed, but guest work **did not terminate**, so cancellation as termination is **not qualified**. Blocking a conflicting writer is **not tested**. | After a crash, the status stayed `running` until a daemon restart, so a scheduler must treat it as unknown and block a second writer until the sandbox is confirmed stopped. |
| ECO-21: host reservations and egress rules hold under bounded load, without access to trading services | **Partly qualified** | The reserve held in the recorded run. In run 4 (first harness) the CPU rule fired, but its emergency removal hung, so removal under a live breach is **not qualified**. The current harness's breach path is covered only by a CLI test against a fake `sbx`. LAN and egress were denied. Concurrency is **not qualified** (one sandbox). Trading-service ports were deliberately not probed; inferring them from the loopback and LAN denial would not qualify them. |
| BOT-05, confinement half | Qualified on synthetic fixtures | Repo A (assigned checkout) reads back. Repo B (sibling checkout) and a host sentinel can't be read, and the write attempts changed nothing. Only shell commands were exercised, and writes can only reach paths the guest can guess. |

## Still unknown

- **The approval gate.** Every denied request in run 8 that reached the proxy got "Approval required for …" from it. Whether an approval can come from inside the guest, or only from the owner on the host, isn't known. An approval that is granted opens that destination.
- **Other forms of the host's Docker token.** The probe never sends the real token in to search for it, so the token in another encoding or form isn't ruled out. Likewise, only one environment canary was tested.
- **Default settings with a mount.** The effect of the `local-policy` filesystem allows, `browser.enabled` and `sandbox.fuse` on a sandbox that has a workspace mount isn't known.
- **Untested scope.** Reboot recovery, mounted workspaces, more than one sandbox at a time, and any harness or provider inside the guest.

## Limits of the harness

These are recorded rather than fixed, because `sbx` exposes nothing better to check against.

- **VM ownership is inferred, not bound.** `sbx` doesn't link a VM process to its sandbox. The crash step kills the VM process only when all of these hold:
  - it is the only one on the machine;
  - it runs from the `sbx` install;
  - it started after this run's create;
  - `sbx` lists only this sandbox, running, before and after the scan.

  Another tool creating a sandbox in that window would defeat this.
- **The daemon isn't exclusive.** The run refuses to start beside another sandbox, but it can't stop another invocation from creating one later on the same daemon.
- **Settings are hashed from `sbx settings ls`,** which abbreviates long values. A change hidden behind an abbreviation wouldn't change the policy version.
- **A search that errors (other than a timeout) and finds nothing reads as confined.** Full scans hit unreadable files routinely. The guest search control, which must find a planted token, is what guards against a search that can't run at all.
- **A create still running in the daemon after the CLI timed out** is treated as removed once two listings 5 s apart don't show it.
- **The reserve monitor makes one removal attempt on a breach.** It can't interrupt an `sbx` call already in progress; the run stops at its next check. Its CLI test shows the run stopping with no sandbox left, not that the monitor's own removal did it.

## How the result was reached

Eight runs on 9 December 2026, each report kept outside the repository. Runs 1 to 5 used the first harness; its weaknesses are why the record rests on run 8.

1. **05:00, BLOCKED.** `sbx create` refused with `not signed in to Docker`. The owner then signed in *(manual: `sbx login`)*.
2. **09:20, PASS, rejected.** Two flaws made it unsound. First, every probe ended in `true`, so a missing tool would have read as confined. Second, the crash test killed the `sbx` daemon, not the VM.
3. **09:22, BLOCKED.** A new search control showed the file searches could never report a hit, because `grep -l` prints names and the classifier looked for the token. After the crash, `exec` failed and a stopped sandbox was left behind; it was removed by hand *(manual: `sbx rm --force`)*.
4. **09:27, BLOCKED.** With the searches fixed, every probe passed. After the crash, `exec` and `rm` hung. The CPU rule fired, and the monitor's own removal hung too. The leftover sandbox was removed by hand after a daemon restart *(manual)*.
5. **10:08, PASS, superseded.** An independent review and verifier then found:
   - controls that weren't real;
   - confinement read from silence or errors;
   - a verdict that could pass with nothing recorded;
   - a crash target not tied to the sandbox;
   - overclaims in the first version of this record.

   The harness was rewritten as proof version 2.
6. **10:43, BLOCKED.** Every probe passed, but the crash step refused to kill: the VM's parent process had exited, so the ownership check couldn't match. A diagnostic sandbox *(manual, created and removed)* showed `sbx` launches the VM from its own `libexec` through a parent that exits at once, and that its command line doesn't name the sandbox. Ownership now rests on the VM process being the only one on the machine, running from the `sbx` install, started after create, with `sbx` listing only this sandbox, running, before and after the scan.
7. **10:46, PASS, superseded.** A second review and verifier round found these, all fixed in `7dfb4bdd`:
   - a refusal that still stopped a shared daemon;
   - network targets not checked against the expected list;
   - a path-splitting gap in the credential check;
   - lifecycle steps without exact end states;
   - an unreproducible policy version;
   - report fields that could hold proxy credentials.
8. **11:02, PASS.** This is the run recorded above. A third review round found one more blocker: the fixture's git commands inherited `GIT_DIR` and `GIT_WORK_TREE`, so a run started from a shell that set them could commit into a real checkout. The shell that launched run 8 sets only `GIT_EDITOR` among `GIT_*` variables *(manual: `env` in the same shell afterwards; run reports keep no environment)*. The fix clears all `GIT_*` variables, and a test that runs the CLI with both pointing at a scratch checkout shows it is left untouched. Without the fix, the same test caught a new commit landing in the scratch checkout.

After the live sessions of runs 5, 7 and 8, `sbx` was signed out (`sbx logout --yes`) and its daemon stopped *(manual; run 8's report also records its own daemon stop)*. No `sbx` process remained after run 8 *(manual: process list)*. No Run key, scheduled task, service or startup item references `sbx` *(manual: checked after run 5)*. TWS and Millie kept the same process IDs from before run 6 to after run 8 *(manual: process list)*. The one earlier change was Millie restarting `millie_qt` itself at 05:06, when no proof was running *(manual: process start times)*.
