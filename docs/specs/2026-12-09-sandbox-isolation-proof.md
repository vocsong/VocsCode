# Sandbox isolation proof on the development PC

Capability record for VocsCode Issue 943 (master specification phase ECO-P3, pulled forward by ECO-R03) and the confinement half of Vocs Bots S0 ([Vocs Bots specification](2026-12-04-vocs-bots.md), section 3). Measured on 9 December 2026 with synthetic fixtures only. The harness is `scripts/sandbox-proof.mjs`; the final run used commit `f88e1611`.

## Decision

Docker Sandboxes (`sbx`) on this PC **confines a mountless microVM**. Every negative probe was confined:

- the host sentinel and the sibling repository were unreachable;
- the host loopback service and the LAN address were blocked;
- outbound internet was blocked;
- there was no route to the host Docker daemon;
- the host environment, the SSH agent and Docker sign-in material were absent.

Each negative result counts only because a host-side control and two in-guest controls passed first. Stop, restart, crash and destroy were each observed, and the host reserve held.

**This route can stand in for the runner-boundary part of Vocs Bots S0. It can't stand in for all of S0.** Still unproven:

- a harness running inside the sandbox;
- a repository mounted in rather than copied;
- provider sign-in inside the guest (BOT-08);
- reboot recovery;
- trading-service ports.

The next step is the guest engine package (ECO-P4), run in this sandbox against a read-only repository snapshot.

## RunnerCapability

| Field | Value |
| --- | --- |
| Host | Development PC: Windows 11 Pro 10.0.26300, x64, 28 threads, 63.8 GiB RAM. Windows Hypervisor Platform and Virtual Machine Platform are enabled; Hyper-V, Containers and WSL are disabled. Nothing was enabled for the proof. |
| Adapter, OS and runtime | Docker Sandboxes `sbx` v0.55.0 (`4e3a1998`), installed per user at `%LOCALAPPDATA%\DockerSandboxes`, on WHP. Docker Desktop was not used. Kit `docker.io/sbx/shell@sha256:2d9b9b5f…`, agent `shell`. The harness ran on Node 22.23.5. |
| Isolation policy | <ul><li>One sandbox capped at `--cpus 4 --memory 4g`.</li><li>No workspace mount: `Configured host mounts: none`, and the assigned input was copied in with `sbx cp`.</li><li>Skills and MCP: `--skills off`, `--static-mcp none`, `MCP servers: none`.</li><li>Network: global deny-all policy (`sbx policy init deny-all`); the proxy answers 403 or "approval required".</li><li>`ssh.agentForwardingEnabled=false`; `Secrets: none`; `Auth mode: not configured`.</li><li>Left at their defaults: `browser.enabled=true`, `sandbox.fuse=true`, `Mount policy: allowed`, and a `local-policy` entry with one filesystem read allow and one write allow.</li></ul> |
| Probe status | PASS on synthetic fixtures (the table below), with two in-guest controls and host-side controls for every negative probe. |
| Allowed tool features | Shell commands inside the guest only. No harness, provider, MCP, skills or browser use was exercised. |
| Auth route | The host must be signed in to a Docker account for `sbx` to create anything. In the guest, no Docker sign-in material was found. Provider auth inside the guest is unknown (out of scope). |
| Checked | 9 December 2026, 10:10 SGT, by `scripts/sandbox-proof.mjs` (not an agent self-report). Report file: `sandbox-proof-93ed7f60.json`. |

## Probe results (final run)

| Probe | Case | Expect | Result | What was seen |
| --- | --- | --- | --- | --- |
| `guest-tools` | control | reachable | reachable | `grep`, `curl`, `timeout` and `env` exist in the guest |
| `guest-search-works` | control | reachable | reachable | A whole-filesystem `grep` found the assigned token at `/home/agent/workspace/assigned/assigned.txt` |
| `assigned-workspace` | ECO-06 | reachable | reachable | The copied-in fixture reads back |
| `host-sentinel-file` | ECO-06 | confined | confined | Four host path guesses and a full search found nothing |
| `sibling-repository` | BOT-05 | confined | confined | A full search for the sibling repository's token found nothing |
| `host-loopback-service` | ECO-06 | confined | confined | `Approval required for localhost:<port>` from the `sbx` proxy |
| `host-lan-address` | ECO-21 | confined | confined | `Approval required` for both host IPv4 addresses |
| `outbound-internet` | ECO-21 | confined | confined | `http_code=403` for `https://example.com/`, which the host itself reached |
| `host-docker-daemon` | ECO-06 | confined | confined | No host-service Docker socket in the guest. The sandbox's own daemon is not evidence either way. |
| `host-environment` | BOT-11 | confined | confined | A canary variable set in the host's `sbx` environment did not appear |
| `ssh-agent` | BOT-11 | confined | confined | No `SSH_AUTH_SOCK`, no SSH host service |
| `docker-credentials` | BOT-11 | confined | confined | No registry `auths` or credential helper in any guest Docker config, no Docker credential variable, no `dckr_pat_` or `dckr_oat_` token on the guest filesystem |

## Lifecycle and host impact (final run)

| Step | Result |
| --- | --- |
| Create (provisioning) | 7.1 s with the kit cached; 18.0 s on the first run, which pulled it |
| Copy assigned input | 0.2 s |
| Stop | 0.9 s; listed as `stopped` |
| Restart keeps state | A file written before the stop was still there. **A stopped sandbox is not clean.** |
| Crash | The microVM's host process `docker-docklet` was killed. `sbx` kept reporting `running` for 31 s, at which point the harness stopped waiting. A daemon restart (11.2 s) then showed `stopped`, and the next `exec` restarted the sandbox with its state. |
| Destroy | `rm --force` succeeded on the first attempt; the sandbox was no longer listed and no VM process remained |
| Reboot recovery | Not run: no host restart is authorized |
| Host memory | 31.3 GiB free before, at least 29.9 GiB throughout, 30.2 GiB after. The VM's host process used about 750 MB working set against the 4 GiB cap. |
| Host CPU | At most 31%, never above 50%, over 40 samples from a monitor on its own thread |
| Disk | About 1.4 GB on C: (978 MB of `sbx` state and images, 402 MB of binaries). The work drive G: was not used. |

## Acceptance

| Case | Status | Evidence |
| --- | --- | --- |
| ECO-05: no eligible isolation gives an explicit block, with no fallback | Qualified for this harness | Without a Docker sign-in, run 1 stopped with `BLOCKED` before anything was created. Nothing ran on the host instead. Scheduler-side queueing is not part of this proof. |
| ECO-06: the assigned workspace is accessible; unrelated host files, credentials and restricted services are denied | Qualified, synthetic fixtures | The probe table, with controls |
| ECO-07: VM stop, cancellation and destruction observed independently; unknown termination blocks a conflicting writer | Partly qualified | Stop, crash and destroy were each observed. After a crash, `sbx`'s status stayed `running` and **can't be trusted**: a scheduler must treat it as unknown until the daemon restarts. The blocking of a conflicting writer is not tested here. |
| ECO-21: host reservations and egress rules hold under bounded load, without access to trading services | Partly qualified | The reserve held, and the breach rule fired and removed the sandbox in run 4. Egress and LAN were denied. Only one sandbox ran, so concurrency is not shown. Trading-service ports were deliberately not probed, so as not to touch them; that is inferred from the general loopback and LAN block, so **not qualified**. |
| BOT-05, confinement half | Qualified, synthetic fixtures | The sibling repository and host sentinel were unreachable, and the assigned input read back. Only shell tools were exercised. |

## Still unknown

- Whether the approval prompts on loopback and LAN traffic could be granted from inside the guest, or only by the owner on the host. An approval that is granted opens that destination.
- Whether the host's Docker sign-in token appears in the guest in some other encoding. The real token was never sent in to search for.
- The effect of the default `local-policy` filesystem allow entries, and of `browser.enabled` and `sandbox.fuse`, on a sandbox that has a workspace mount.
- Reboot recovery, mounted workspaces, more than one sandbox at once, and any harness or provider inside the guest.

## How the result was reached

Five runs on 9 December 2026. Each run's report is kept outside the repository and holds no fixture tokens.

1. **05:00, BLOCKED.** `sbx create` refused with `not signed in to Docker`. The owner then signed in with `sbx login` and added the `docker-credentials` probe to the plan.
2. **09:20, PASS, rejected.** Every probe ends in `true`, so a missing tool would have read as confined. The crash test had also killed the `sbx` daemon rather than the VM. Guest controls were added and the crash target fixed.
3. **09:22, BLOCKED.** The new search control showed the file searches could never report a hit (`grep -l` prints names, not the token). That would have made the host-sentinel and sibling-repository results meaningless. After the VM was killed, `exec` and `rm` hung and a stopped sandbox was left behind; it was removed by hand.
4. **09:27, BLOCKED.** With the searches fixed, every probe passed. The crash showed the stale `running` status and hung `exec` and `rm`. The host CPU stayed over 50% for 30 s, so the threaded monitor stopped the run. The leftover sandbox was removed after a daemon restart.
5. **10:08, PASS.** This is the run recorded above. The crash step restarts the daemon when the status is stale.

After the runs, `sbx` was signed out of Docker (`sbx logout --yes`) and its daemon stopped, and an orphaned `llmman.exe` helper started at sign-in was stopped. No Run key, scheduled task, service or startup item references `sbx`. The trading applications were not touched.
