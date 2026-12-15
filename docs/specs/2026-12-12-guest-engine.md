# ECO-P4: Full-engine guest package

Status: plan approved by owner · 12 December 2026 · no runner qualification implied

Run a complete Vocs Engine in a dedicated Linux guest without sharing the host checkout or account. An operator can reopen a persistent Session after restart or collect a disposable run's evidence and verify that its guest is gone. A broken connection proves neither completion nor termination.

## Settled decisions

1. Follow [Ecosystem v0.3.2, topology T2 and §20](https://github.com/vocsong/vocs.io/blob/d70ae01f34a9490550641e1a20a4940c853d772f/docs/architecture/ECOSYSTEM.md). The guest engine owns the Session journal, receipts and approvals. The trusted host supervisor, separate from the guest worker, registers the instance, controls its lifetime and independently verifies exports. This is not a host engine launching only a harness in the guest.
2. Plan P4 first. Before G1, build both native turn adapters and record the owner-operated [engine S5](2026-12-06-vocs-engine.md) results for Claude Code and Antigravity on VOCS-PC, then clean Linux (ENG-10/11). Report blocked routes separately; neither a blocked route nor readiness alone passes this gate. Native success does not authorize guest credentials.
3. Packaging is not isolation. Reuse the [P3 proof](2026-12-09-sandbox-isolation-proof.md) only for the configuration and observations it covers. Require fresh qualification for the actual image, runtime and workload before advertising that capability.
4. Preserve one normalized `SessionEvent` stream. No migration of desktop Sessions or Bots. New engine-backed Bot jobs belong to P5 at the earliest.

## Approved defaults

Start with an offline Linux x86-64 OCI image and a mountless Docker Sandboxes microVM as the first isolation candidate. Run one workspace and one active writer per guest. Require explicit persistent or disposable mode. Refuse missing or unsupported capabilities rather than switching to native execution, a weaker isolation tier or a paid route (ECO-05). No automatic evidence waiver.

## Behaviour

**Provision.** The host pins image digest, engine and protocol versions, runtime configuration, workspace identity and candidate digest. Check effective mounts, network, identities and resource limits before sending inputs. Copy only declared workspace files and authorized context into a private workspace. Reject redirects and traversal. No host home, shared skills, host MCP, device credentials, daemon socket or provider network. Keep the engine store and control channel under a supervisor identity inaccessible to the harness identity. If separation cannot be enforced, block the run.

**Control.** Use the runtime's scoped execution channel to invoke the guest CLI, not a host-supplied shell command or open port. The host binds each request to a registered guest incarnation, caller, Session scope, permitted operation and expiry. Check current authority on reconnect; preserve the mutation’s `intent_id`, controller generation, approval scope and event cursor. A `request_id` correlates a reply only. Reusing an `intent_id` with changed canonical content fails; a new correlation ID never creates a new intent. The harness cannot issue control requests or attest to its own results. Return errors separately from Session events.

**Recover.** Before dispatch, persist the host's guest identity, workspace reservation, intent ID and canonical request, candidate, required outputs and lifecycle intent outside the guest. After host restart reconcile with runtime observations, guest admission receipts and terminal journal records before accepting new work. Never resend an ambiguous turn or restart a stopped guest during reconciliation. Reopen persistent guests only with matching private state and exclusive ownership; refuse incompatible versions without mutating state. Revoke old bridge grants and reauthorize access. A reopened Session is not proof of native provider continuation.

**Stop.** Record cancellation intent, request worker stop and observe the process tree. If that fails, stop the dedicated sandbox and verify its state independently. Client exit, timeout and stale runtime status leave termination unknown. Keep the workspace reserved across restarts until the previous writer is proven gone and fenced against restart. Preserve a late completion as observed, not a fabricated cancellation. Stopped does not mean destroyed.

**Export and destroy.** Freeze the workload before collection. If the sandbox was stopped, use a separately qualified read-only recovery channel without restarting the guest or its worker, or retain the guest as blocked. The host checks a bounded manifest against its predeclared output set, guest incarnation, Session, intent ID, terminal journal record (not the admission receipt), candidate and artifact names, lengths and SHA-256 digests. Recompute hashes from received bytes, reject links, duplicates, extra or missing entries, and exclude secrets and raw traces. A matching digest proves integrity, not correctness of untrusted output.

Persist verified bytes and a durable host export record (the host receipt, distinct from an Engine Session admission receipt) before allowing destruction. Retry by export identity without repeating the turn. A crash before the receipt leaves export pending; after the receipt resume only teardown. Persistent stop retains private state; explicit deletion uses the same export gate as disposable cleanup. Confirm deletion against the exact runtime instance and private storage before reporting destroyed. If evidence is lost, record the gap, never success. Unknown deletion remains visible for reconciliation.

## Test seams and acceptance

Each row starts from a fresh synthetic workspace. Record source revision, package and image digests, runtime and effective configuration, fixture version and a redacted per-case verdict. Missing observations are unverified. Run the project policy for every slice; packaged and runtime tests below supplement it. No Electron surface changes.

| ID | Starting state and action | Required observation | Seam and owner |
| --- | --- | --- | --- |
| G-01 | Clean Linux, pinned image; repeat with corrupt payload and unsupported target | Version and doctor work without Electron or a checkout; bad inputs fail before execution | Package smoke · Release |
| G-02 | Run identical native and guest offline fixtures ENG-02–07, 09, 12–13, including real disposable writes | Same ordered logical events, receipts, approval outcomes, scope denials and file effects; no provider traffic | CLI contract replay · Engine QA |
| G-03 | Two guests; swap grants, replay after expiry, retry the same intent with a new correlation ID and then with changed content, attempt store and control access as harness | No cross-read, mutation, second admission or disclosure; authorized reconnect continues from cursor | Bridge integration and guest identity probes · Runtime |
| G-04 | Persistent Session with pending approval; interrupt before and after dispatch, restart host and guest, attempt second writer | One journal and receipt history, no automatic redispatch, unresolved effects visible, stale writer denied | Store and runtime fault injection · Engine |
| G-05 | Long-running descendant; drop client, cancel, simulate stale status, restart host before reconciliation and attempt recovery after forced stop | Successor blocked while unknown; independent stop evidence required; no restart for export; late results retained (ECO-07) | Real sandbox plus injected observations · Compute |
| G-06 | Disposable cleanup and explicit persistent deletion; alter candidate or bytes, supply only an admission receipt, inject synthetic secrets and raw traces, interrupt transfer and crash around host receipt commit | Invalid export blocks deletion; no secret or raw trace in verified bytes; retry commits one verified bundle, readable after confirmed destruction (ECO-08) | Export fault tests and host readback · Evidence |
| G-07 | Inspect actual guest with synthetic host file, device credential, Docker login and SSH agent canaries;  repeat with forbidden mount, excess network or missing separation | No implicit access; unsafe configurations blocked before input; no fallback | Effective runtime inspection · Compute |
| G-08 | On one pinned build run both modes through the host bridge, including forced stop, read-only recovery and failed deletion | Without a qualified recovery channel retain the stopped guest as blocked. Otherwise prove export without restarting it. Persistent reopen and disposable export pass; no implicit resume, lost evidence or false cleanup; unresolved cases block qualification | Integrated run on qualified target · Release QA |

## Prior art

Use the [engine acceptance report](../ENGINE.md) for fixture provenance, not as a guest pass. Extend the existing CLI, offline Pi worker, engine smoke and sandbox probes. OCI-only tests cannot establish microVM confinement; synthetic fixtures cannot establish live provider support.

## Slices

Paths below allocate ownership; new guest components are proposed, not existing APIs. Each PR includes its negative tests and reruns the affected package or sandbox flow. L0/L1 and any formal checks follow the base policy; L2 here denotes additional end-to-end proof.

| ID | Deliverable | Depends on | Owns | Proof |
| --- | --- | --- | --- | --- |
| G1 | Build and boot checksummed OCI package | S5 above | `engine/guest/image/`, `scripts/package-engine.mjs`, `scripts/guest-smoke.mjs` | G-01 · L0/L1/L2 |
| G2 | Register a mountless instance and run one scoped offline turn | G1 | `engine/guest/bridge/`, `engine/cli/`, `engine/runner/`, `engine/Cargo.*`, `scripts/guest-contract.mjs` | G-02/03/07 · L0/L1/L2 |
| G3 | Persistent restart, writer fencing and cancellation | G2 | `engine/guest/lifecycle/`, `engine/store/`, `scripts/guest-recovery.mjs` | G-04/05 · L0/L1/L2 |
| G4 | Export a quiescent fixture to a durable host receipt without deleting it | G2 | `engine/guest/export/`, `engine/Cargo.*`, `scripts/guest-export.mjs` | G-06 through receipt · L0/L1/L2 |
| G5 | Connect teardown, run both modes and publish qualification matrix | G3, G4 | `engine/guest/`, `engine/cli/`, `scripts/guest-acceptance.mjs`, `docs/ENGINE.md` | G-01–08 · L0/L1/L2 |

G2 owns the host’s durable pre-dispatch record in `engine/guest/bridge/` and tests crash recovery of the reservation before dispatch. G3 tests the stop fence without an exporter. G4 owns read-only export and the host export record. G5 reruns G-05 and G-06 with actual teardown. Security-boundary changes require explicit owner approval regardless of path selection. Release QA records the results; only the owner can approve qualification for the tested configuration.

G2 defines the lifecycle and export interfaces and registers their module skeletons so G3 and G4 can proceed independently. The first digest-bearing Rust slice pins the approved `sha2` ([engine amendment A12](2026-12-06-vocs-engine.md#11-review-amendments), ECO-R05); other new runtime dependencies require owner approval. Release QA repeats G5 on `develop` after merge and records unsupported capabilities separately.

- [ ] G1 Boot image
- [ ] G2 Prove guest contract and boundaries
- [ ] G3 Recover and stop
- [ ] G4 Verify export
- [ ] G5 Confirm destruction and qualify both modes

## Out of scope

Public image publication, cloud placement, unattended provider use, credential forwarding, shared guests, guest evidence waivers, desktop UI changes and Bots cutover. No merge, release or deployment authority follows from an export.
