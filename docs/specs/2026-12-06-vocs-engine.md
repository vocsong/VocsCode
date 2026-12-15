# Vocs Engine: headless session runtime

**Status:** Signed off by the owner · 6 December 2026 · reviewed against the repository at `bc72102b` and draft PR 920; amendments in [section 11](#11-review-amendments) (A12 added 9 December 2026), plan in [section 12](#12-implementation-plan)  
**Scope:** Standalone local pilot, with a contract that later supports Vocs Bots and other bot clients. This document does not authorize deployment, provider login, migration or unattended execution.

## 1. Outcome

Vocs Code should be able to run an inspectable, resumable session without Electron. A local CLI can create a session, follow its events, disconnect, reconnect, approve or deny a pending action when authorized, and inspect the final result. A future desktop client or bot uses the same contract rather than starting another harness or maintaining a parallel transcript.

Build **a Rust session runtime**, not a new model harness. Rust owns the durable record and supervises execution. Existing harness adapters retain provider-specific behavior. A bot layer supplies personality, memory, context and job delegation. A VM is one possible execution target, not an engine dependency. The first goal is a verified headless package with a safe offline fixture and independently proven provider routes, not an Electron replacement.

### Pilot exit criteria

1. The same packaged workflow passes on supported Windows and Linux targets without an Electron process, a GUI, a VM, provider credentials, or model inference. Run the Linux proof on Voxy's cloud computer if the normal environment supports the local transport; otherwise record the actual blocker and use a supported Linux reference host without claiming Voxy parity.
2. A CLI disconnect does not end its engine or duplicate the session. Reconnect replays the stored event suffix and preserves an actionable approval if its original live request still exists.
3. A lost reply, controller takeover, or engine restart cannot cause a command or job to be submitted twice automatically.
4. On **VOCS-PC first**, verify Claude Code and Antigravity through their respective official owner sign-ins, one explicitly owner-initiated subscription turn and a same-session reopen each. Repeat on clean, owner-accessible headless Linux. A live result is reported per provider and platform, separately from engine readiness.
5. No existing desktop session/profile is migrated and no permission, model, harness, workspace or billing route changes silently.

## 2. Settled decisions and boundaries

| ID | Decision |
|---|---|
| D01 | Rust is authoritative for **new, opt-in pilot sessions** only. Legacy Electron sessions keep their existing owner, state and controls. |
| D02 | Prove a standalone headless engine with the offline Pi fixture before any Hyper-V work. |
| D03 | The engine outlives a disconnected CLI. In the pilot it is started explicitly; no service installation or startup at OS login. An engine crash is distinct from a CLI disconnect. |
| D04 | The engine's responsibility is the Session layer. Bot product behavior belongs above it; runner and VM placement are independent. |
| D05 | One Session primitive supports both a persistent **Bot Session** and an outcome-scoped **Job Session**. They share lifecycle mechanisms, not purpose, context or default access. |
| D06 | A Bot Session routes repository reads and commands through a Job Session, including quick repo lookups. Authorized results can be read without opening the repo in the Bot Session. |
| D07 | An explicit owner instruction can start a Bot job inside an existing grant. Ambiguous or out-of-grant work does not start. Authorization to submit is not authorization to edit, publish or merge. |
| D08 | A harness change on a Job Session produces a linked successor after the original writer is confirmed stopped. No disguised cross-harness replay. |
| D09 | Bot-agnostic local contract. Vocs Bots, Grokbot, Muse and Dots can each be clients on a machine they control or can legitimately access. No requirement to route them back through VOCS-PC; no claim any external client has been qualified. |
| D10 | Deliver a standalone package and document runtime prerequisites. Offline Pi tests establish engine behavior; Claude Code and Antigravity establish subscription-path behavior independently. |
| D11 | Signed-in testing order: VOCS-PC, then clean headless Linux. Use official sign-in, no API-key fallback, and record evidence per route and machine. |
| D12 | Readiness checks belong to the engine; credential entry stays with the owner in the official CLI. No guided secret handoff or credential-entry tool in v1. |
| D13 | One active controller per Session; multiple authorized viewers. Control and approval authority remain independent. |
| D14 | Ship the versioned Session contract before a public plugin API. vstack is a candidate first external evidence client, not a runtime dependency. |

**Established baseline, not pilot proof.** Vocs Code already normalizes harness events, has a read-only Windows CLI preview attached to the running desktop, and has a separate remote controller with durable intent receipts. Do not repurpose those endpoints or change their behavior in the pilot. Existing Antigravity over ACP and its historical signed-in desktop smoke are precedents, not evidence that the standalone engine is ready. The Vocs Bots preview has a separate owner-edited preference record but blocks actual Bot chat and job execution; this design does not turn those flags on.

## 3. Architecture and responsibilities

```text
  Local CLI / future Desktop / Vocs Bots / other bot client
                          |
                 Versioned Session contract
                          |
    Rust Engine: admission, journal, controller, approvals,
                 run lifecycle, recovery, evidence links
                   /                            \
        Pilot store                         Runner interface
    records + sequenced events                      |
                                         Local worker supervisor
                                                    |
                                   Existing harness adapter worker
                                                    |
                                  Official runtime / model provider

  Later: qualified VM or remote runner behind the same runner interface.
  Bot policy and memory never move into the engine merely to use a harness.
```

| Component | Owns | Does not own |
|---|---|---|
| Engine | Session IDs, authenticated local admission, limits, event ordering, control revisions, receipts, run/approval state, durable history | Provider credentials, model loop, bot persona, desktop rendering |
| Runner | Target capability/readiness, workspace binding, supervised worker lifecycle, cancellation and observable termination | Permission escalation, changing billing route or scheduling a retry without admission |
| Harness adapter | Vendor protocol, native session handle, prompt and event translation, runtime capabilities, provider-specific readiness | Engine Session IDs, persisted grants, external client authorization |
| Bot layer | Profile and durable identity, owner-approved personal memory, context policy, job handoff, inbox/status experience | Direct repo tools in Bot Sessions, running against a different workspace without a grant |
| Clients | User interaction, display, relaying explicitly authorized intents | Authoritative state or treating disconnect as completion |
| Verifier | Checks and candidate-bound verification result (for example vstack) | Job admission, merge authority or rewriting history |

Execution target and client origin are distinct. A separate assistant on its own machine can invoke its **local** engine. It may not possess the same subscriptions, repos or capabilities as another engine. The semantic contract is the same; capabilities and grants are discovered per installation. No multi-tenant service or cross-machine credential sync is implied.

### Session vocabulary and data model

- **Session:** Runtime-neutral durable identity, event stream and lifecycle. A **Turn** is one submitted prompt/action sequence inside it. The engine issues Session IDs; native provider thread IDs are opaque adapter state, not interchangeable IDs.
- **Bot Session:** Persistent logical conversation. The bot identity/profile, personal preferences, open decisions and result links live with the Bot product. It can keep continuity across native harness threads. The engine receives bounded turn context, records the executed route, and rejects repo execution from a chat-only profile. Product and permission checks cannot rely on a prompt saying “do not use tools.”
- **Job Session:** A repository-scoped attempt with an immutable initial brief and grant references, runtime binding, its own transcript and result. Follow-up within the same native thread and scope resumes the same Job Session. Harness replacement creates a linked successor with a fresh scope check and handoff; no implicit transfer of pending approvals or expanded permissions. Pin the same workspace for a continuation only after reconciling prior writers and recording its current identity.
- **Harness-native subagent:** A child run reported by its adapter, not automatically a separate Engine Session. A managed child Job Session, later, needs its own ID and an equal or narrower grant.
- **Provenance:** Record requested and effective machine/runner, harness, adapter/runtime version, model if reported, and auth route, separately. Unknown stays unknown. Public events exclude credentials and provider account secrets.

Future Bot context policy: keep personal preferences independently editable, project knowledge in the project, and job history with the job. Handoff includes the brief, allowed scope, constraints and selected references, never the entire bot conversation by default. Keep grants, approvals, active follow-ups and verification metadata outside compaction. “Forget” clears explicit preference data; older transcript text cannot silently re-promote it. A provider-native compact/resume operation is not the same as a Bot memory decision. Turn-local retrieved context may be appended late while preserving stable prompt prefixes where the harness allows. Cache misses may affect cost, not correctness or authorization. Bot memory implementation, cache tuning and scheduled workflows are not part of the pilot.

## 4. Local contract, lifecycle and recovery

### Contract sketch

Pilot defaults: versioned JSON request/reply envelopes; UTF-8 sequenced events streamed as NDJSON in the CLI; human diagnostics on stderr, machine-readable output on stdout. Avoid an HTTP-only or Electron IPC-only dependency. Example endpoint names below define semantics, not frozen public SDK signatures.

| Operation | Required behavior |
|---|---|
| engine.info / runner.doctor | Return protocol/capabilities, target, engine version, transport and sanitized readiness. Unsupported features return explicit errors. |
| session.create | Accept kind, approved project/workspace ref where relevant, requested harness/target/auth route and an intent ID. Return Session ID. Creation does not itself prompt a model. |
| session.get / session.events | Read a permitted Session. Return a snapshot and subsequent events after an exclusive sequence cursor. Reconnect does not submit a new Turn. |
| controller.acquire / transfer / release | Explicit, authorized control; generation increases on takeover/recovery. Old generations cannot mutate. Viewer privilege is independent. |
| turn.submit / session.stop | Require correct controller generation, grant, Session revision where applicable and durable request identity. Return an admission receipt. Stop acknowledgement is not proof of stop. No implicit forced termination via retry. |
| approval.decide | Reference exact Approval ID, revision, attempt and outcome. Check approver authority separately; consume the decision once and return its existing receipt on exact retry. |
| operation.get | Return authorized historical receipt even if its controller is no longer active. Viewing it does not confer permission to submit anything. |

Every response states a stable result or error code and enough safe detail to act. Proposed codes: UNSUPPORTED_PROTOCOL, NOT_AUTHORIZED, STALE_CONTROLLER, REVISION_CONFLICT, INTENT_PAYLOAD_CONFLICT, RUNNER_UNAVAILABLE, SIGN_IN_REQUIRED, AUTH_ROUTE_MISMATCH, AUTH_ROUTE_UNKNOWN, RECOVERY_REQUIRED. CLI JSON includes a nonzero exit on failed commands, distinguishes admission from completion, and never interleaves log lines into the event stream. Build the CLI as the reference client. Publish a typed TypeScript wrapper only after command/event semantics settle; SDK consumers need not embed Rust.

```json
{"v":1,"request_id":"rq_17","intent_id":"intent_42","op":"turn.submit","session_id":"s_01","controller_generation":3,"expected_revision":12,"input":{"text":"Run the offline fixture"}}
{"v":1,"request_id":"rq_17","outcome":"accepted","operation_id":"op_42","session_id":"s_01","revision":13}
{"v":1,"session_id":"s_01","seq":14,"revision":7,"ts_ms":1796562949194,"actor":{"type":"worker","id":"r_02"},"kind":"approval.requested","data":{"approval_id":"a_09","attempt_id":"r_02","request":{"title":"Write file"}}}
```

### Transport and persistence

1. **Two boundaries:** Worker traffic uses supervised stdio wherever the existing harness supports it. Client-to-engine communication has a separate local endpoint that can outlive each CLI client. Do not claim a child process pipe alone provides reconnect or multi-viewer support. No network listener, system service, public MCP or remote tunnel in the pilot.
2. **Reference transport default:** Put the local endpoint behind one transport interface. For the offline package, a private, bounded file mailbox is an acceptable portable reference: atomically publish unique requests and atomically publish replies in an owner-only local state directory; one engine drains it; CLI reads canonical events through mediated queries and can stream by polling with an event cursor. Reject shared/network directories, symlink/reparse-point redirection, foreign ownership, oversized payloads and unavailable privacy enforcement. Verify the chosen filesystem's publishing and durability properties. Never place secrets in mailbox requests. A native local IPC transport can later conform to the same tests; if a target cannot support the chosen transport within its permissions, report it as unsupported rather than relaxing controls.
3. **State default:** Use transactional embedded storage (proposed SQLite), private to the preview, with one authoritative engine writer per profile. Process and verify exclusive ownership before accepting writes. Clients and workers do not open the database for mutation. Suggested records: sessions, attempts, operations/receipts, controllers, grants, approvals, event stream, evidence refs and schema version. Persist normalized events, not unfiltered protocol dumps. Ship forward migrations and backup/export guidance; never open the existing Electron profile for pilot writes.
4. **Atomic admission:** Within a transaction check grant, controller generation and revision; commit intent fingerprint, receipt and initial event before dispatch. The uniqueness scope binds the intent to owner/client and target installation. Exact duplicate returns its prior safe receipt to an authorized viewer; same key with different canonical input fails. Store retirement/tombstone or admission-window expiry so pruning cannot re-admit an old write. Do not promise exactly-once external effects: after a crash at the dispatch boundary, reconcile, do not dispatch a second time.
5. **Event delivery:** Sequence is per Session; clients reconnect with a cursor and deduplicate. Initial snapshot includes its high-water mark. On a gap, request a fresh authorized snapshot rather than pretending the stream is complete. Bound payloads, output buffers, stream readers and stored logs. Slow viewers never block approvals or process supervision.
6. **Same-account limit:** An owner-only on-disk endpoint and high-entropy per-client grants restrict the supported interface; they do not isolate mutually hostile apps running as the same OS user. Do not claim that a second app or harness on that user cannot see owner files. The offline proof uses trusted fixture workers and no secrets. Real unattended execution requires an independently qualified boundary; do not promote a same-user pilot into a security guarantee.

### States and fault handling

| Situation | Required observable result |
|---|---|
| Create or resume | New is idle. Resume reconnects a viewer/controller to the existing record. Starting a native run happens only on admitted turn/launch. |
| In flight | Persist admitted → starting → running, with distinct waiting-for-approval and stop-requested facts. A transient stdout silence is neither success nor failure. |
| End of turn | Record completed, failed, cancelled, blocked or unknown with source evidence. Session remains inspectable; no inference of merge/deploy/verification from harness completion. |
| Client closes while approval is pending | Engine and worker continue waiting, subject to policy timeout. New client sees the same ID and scope. A duplicate approval or stale revision cannot advance it. |
| Engine or worker lost | If the live native approval channel is gone, keep the historical approval visible but mark it non-actionable. Reconcile a surviving worker through validated runner identity; otherwise show unknown or interrupted with reason. No automatic rerun, no assumption a saved PID proves identity. |
| Stop races with finish | Record stop requested and actual outcome separately. Completion can win the race. Verify tracked writers ended; unknown blocks a successor. |
| Control changes while a reply is lost | A's old receipt can be read by A if still permitted. A's new write under the old generation is rejected. B sees the same session and pending approval. Ownership transfer cannot widen repo grants. |
| Harness replacement | Reconcile and confirm prior writer stopped. Preserve original records; new session links predecessor with scoped brief, approved workspace, and new auth/model provenance. |
| Restart after ambiguous dispatch | Show last known receipt, worker identity evidence and current owner/action. Never reconstruct a new provider prompt from host history to “recover” the old operation. |

Serialize mutation through the engine, make control explicit, and treat grant revocation separately from verified process exit. The supervisor should own verified process handles and a bounded graceful-stop sequence, then permitted escalation if required; if the target can't prove process-tree containment/termination, report that limitation. A disconnect is not a stop signal. Two jobs must not gain simultaneous write access to one pilot checkout inadvertently; use canonical workspace identity and explicit reservation.

## 5. Provider authentication and readiness

**Three independent facts:** Vocs identity authorizes a Vocs action; provider sign-in enables a runtime profile; a successful turn on that profile establishes observed execution. None implies the others. Do not infer authentication from binary presence, billing from model label, or automation eligibility from an owner-initiated success. No account login is part of offline CI.

| Route | Owner step | Engine check and handling |
|---|---|---|
| Pi fixture | None | Use a fixed scripted response and disposable workspace. Test the same adapter/worker boundary with no API endpoint or real account. |
| Claude Code | On the selected target, complete the supported Claude Code CLI sign-in for the intended Claude account. | Use the official CLI auth status as readiness evidence. Check the adapter's actual launch route, effective environment and supported account/backend provenance with existing Vocs Claude logic. An ambient API key, third-party backend or unidentified route must not count as a subscription result. |
| Antigravity | On the selected target, run the official login flow. For headless access, Google documents agy acp --login with a browser and terminal code. | Reuse the existing initialize/list-sessions ACP readiness probe with no inference. Scrub inherited route overrides using the existing allowlisted logic; if the route still cannot be established, report unknown rather than test under an unverified billing route. Retain the current desktop direct-user guard. |
| Codex and other harnesses | Not required to pass the signed-in pilot. | Add a separate adapter-specific readiness/test matrix later. Presence of an installed binary is not a supported route claim. |
| API-key mode, later | Explicitly chosen and configured on the target by the owner. | Separate auth route with separate credential reference and billing. Never use as fallback from subscription or surface secret values to clients. No new API-key storage/UX in the pilot. |

Readiness states distinguish runtime missing, incompatible, sign-in needed, route verified, route mismatch, target unavailable and unknown. Time out probes and report unknown with redacted reason; distinguish a provider/network error from a login demand. A status command does not begin sign-in, invoke inference or inspect credential files. The CLI handles secrets through vendor-supported storage under the owner-authorized profile. Avoid account identities in shared output unless necessary and authorized; use a sanitized account label if useful. Drop provider secrets from environment inherited by unrelated workers, crash reports and test artifacts.

**Owner-only handoff example:** The owner explicitly chooses Antigravity on VOCS-PC, runs the official agy login command on that machine, completes Google approval in their browser, and enters any temporary code directly in the waiting vendor CLI. Vocs Engine subsequently checks readiness, and an explicitly requested direct-owner turn performs the live proof. Do not paste codes into bot chat, persist them as Session events, or copy credential directories into a VM. On clean headless Linux the owner must have an authorized private terminal or another supported provider flow; no private input channel means the route remains blocked. An owner completing sign-in is not permission for scheduled or agent-originated subscription use.

### Live verification runbook

- **Prior to use:** Obtain authorization for the named machine, provider, one owner-initiated test conversation and proof of resume. Use synthetic content, a disposable checkout, no live trading, no workspace with real secrets, no desktop changes or host restarts.
- **Order:** VOCS-PC Claude Code and Antigravity first, then the same checks on a clean owner-accessible Linux host. Run the no-auth Pi fixture on both OSes regardless of the live outcome.
- **Evidence, per combination:** Record artifact digest and commit, target/OS, binary and adapter versions, approved auth route, probe verdict, absence of paid fallback, actual route evidence, sanitized response, Session/native binding as applicable, and reopening the same Session. To prove provider continuity rather than just historical display, explicitly authorize a short second turn with fixture context referencing the first, where supported. Local transcript reopen alone must not be labeled native continuity.
- **Failure rule:** No output or route evidence means not verified. A blocked provider does not invalidate the offline runtime proof. Do not bypass a provider restriction, forward codes via chat, clone a signed-in VM, or substitute a paid call to make a check green.
- **Cleanup:** Stop the proof session, clean only test artifacts the owner authorized for removal, and report whether the test profile remains signed in. No automatic sign-out of the owner's normal profile.

## 6. Permissions, safety and observability

Use explicit actions and least privilege. The engine checks client/owner identity and grant at admission and again at dispatch if state may have changed. Repository authorization is bounded to a canonical path, known revision/workspace, allowed operations and runner profile; check aliases and traversal across symlinks/junctions rather than treating path strings as containment. A repository, transcript or adapter message can supply data but cannot grant access, choose a different subscription or authorize a shell command. A guide, check result or tool description is not an approval.

| Boundary | Pilot behavior | Future requirement |
|---|---|---|
| Owner vs bot client | Separate viewer, controller and approver permissions, with explicit local enablement and revocation. Bot-originated launches are not live subscription tests. | Remote authentication/authorization, route-aware grants, and explicit supported automation policy before opening a bridge. |
| Bot vs Job | Bot profile is chat-only in v1 design; repo access requires the Job path. No future grants inferred from conversation memory. | Demonstrate actual enforcement across supported adapters before live unattended rollout. |
| Host vs worker | Offline fixtures and owner-operated synthetic live jobs on trusted targets. Local process supervision is not a sandbox. | Pass positive and negative isolation fixtures on a qualified runner: assigned checkout accessible, other projects/host files and credential material denied, no implicit fallback, reliable termination and bounded egress where applicable. |
| VM vs engine | None required; declare capabilities and keep runner interface separable. | Optional warm, owner-controlled guest; host manages Session state, guest manages worker execution. Verify runtime compatibility, guest readiness, credential isolation and recovery. Hyper-V is a candidate, not a requirement or default install action. |
| Verification vs delivery | Record checks separately from execution and keep candidate references inspectable. | vstack can attach a report by reference/digest scoped to Session/attempt, repo, base and candidate; changed candidate marks prior evidence stale. A user or forge gate controls any future PR/merge authorization. |

**Logs and UX:** Keep an owner-local event trail for admission, controller transfers, approval dispositions, worker start/stop, route changes/rejections and recovery. Distinguish logs from transcripts, and both from cryptographic verification evidence. Export only redacted diagnostics by explicit action. Default telemetry is local, with no external forwarding or raw prompt export. Useful counters: time to first event, approval wait time, events replayed on reconnect, rejected stale writes, duplicate receipts, stop latency, uncertain runs and route failures. Report which target and adapter actually ran and whether the next action belongs to the owner, the engine or nobody. Never emit credentials, one-time codes or account cookies in logs, IPC errors or process output intended for clients.

**Resource and recovery defaults:** One active worker per fixture workspace; bounded worker/queue count, timeouts, output and storage limits; no open listener or install-time environment changes. Use configurable conservative limits and document defaults in the build, with support for cancellation at each phase. Store controller generations, approvals and authorization separately from summaries. Keep audit retention explicit; archive terminal history without turning expired request identities into valid new operations. Production retention/export and policy for clearing historical transcripts are separate decisions.

## 7. Acceptance matrix

A pass needs the observed output, platform/runtime versions, artifact digest and actual eligibility. A skipped case, fixture mismatch, inferred result or acceptance of a command is not a pass. Run independent verification where repository policy requires it.

| ID | Scenario and observable pass | Owner / seam |
|---|---|---|
| ENG-01 | Install/unpack on clean Windows and Linux without a checkout-local Electron runtime. CLI and engine version/doctor work; documented dependencies only; unsupported target yields reason, not a workaround. | Release/QA · packaged clean-host smoke |
| ENG-02 | Offline Pi worker: create, send one scripted turn, observe ordered tool and transcript events, prove provider network was not used, end session and inspect result. | Core + adapters · adapter integration |
| ENG-03 | Hold a disposable write at approval. Kill/disconnect only the CLI; prove no write before approval. Reconnect same Session and exercise both approve-once and deny in separate cases; assert file and event outcomes. | Core + QA · packaged integration |
| ENG-04 | A submits; drop the reply after durable admission. B takes control. A can recover the original receipt if still authorized but cannot submit a new mutation with its old generation. B sees the same pending approval. An unprivileged viewer cannot approve it. | Core + QA · crash/fault-injected protocol test |
| ENG-05 | Crash immediately before/after dispatch and around receipt persistence; restart against the same store. No automatic second provider prompt, no false completion, and ambiguous worker state is visible. An exact duplicate is returned or held, not re-admitted. | Core · store and supervisor fault injection |
| ENG-06 | Exercise graceful stop, late completion after cancellation, worker exit and unknown state with a disposable descendant. Do not claim termination until observed. Unknown blocks same-workspace successor or another writer. | Runner · process integration |
| ENG-07 | Open a stream from a saved cursor; no duplicate logical events. Slow or unauthorized clients cannot block the worker or read another Session. Use synthetic scopes and exercise rejection on invalid paths, wrong controller and malformed input. | Core + reviewer · protocol and access tests |
| ENG-08 | Legacy desktop fixtures still open through existing routes, and pilot operations cannot modify their state. Verify separate profiles and no global installer, network or provider settings changes. | Desktop/QA · compatibility smoke |
| ENG-09 | Drop or simulate invalid provider authentication; doctor reports the actual unavailable/mismatch state, with no run, secret leakage or API fallback. | Adapters · fixture baselines and launch provenance assertions |
| ENG-10 | VOCS-PC: Claude Code and Antigravity each show verified route, owner initiates one successful subscription turn, and same Session reopens. Record native continuation separately if tested. | Owner + QA · live per-provider runbook |
| ENG-11 | Clean headless Linux: repeat ENG-10 using an independently authorized profile and a supported terminal flow. If the cloud route is blocked, report its exact reason separately from any alternate host proof. | Owner + QA · live per-provider runbook |
| ENG-12 | Two thin client fixtures use the same contract and can read a permitted Session by ID. No Vocs Bot identity required. One cannot read or mutate outside its grant. This is not a claim of production Grokbot/Muse/Dots support. | Core · contract conformance |
| ENG-13 | Contract validates both kinds: a Bot Session cannot open repo content directly; a Job Session accepts explicit authorized scope. Reject ambiguous handoff and prove harness successor linkage on fixture data without recycling old approvals. | Core + product · policy and synthetic handoff |
| ENG-14 | If the later vstack slice runs, attach report bound to candidate A. Candidate B marks A stale for acceptance but keeps it inspectable. No tool result can mark deployment or merge authorized. | Verification owner · external JSON contract |

Suggested verification: Rust fmt/check/clippy and unit/integration suite for new crates; affected existing TypeScript tests for adapter boundaries; Windows/Linux packaged smoke; explicit separate live report. For concurrency, test adversarial ordering deterministically with fault injection and a fake clock, especially restart and stale control generations. Save only sanitized evidence in CI and PR materials. The release report separates offline pass, platform packaging, live provider qualification, native resume and future features.

## 8. Implementation slices

Paths below are proposed ownership boundaries, not existing files. Keep all work in the Vocs Code repository. Align with the repo's current conventions and verification gates before opening an implementation PR. Use separate opt-in PRs, not a branch that replaces the product wholesale.

| Slice | Depends on | Suggested ownership and checklist |
|---|---|---|
| S0 · Pin baselines and fixtures | — | Docs/tests owner. Inspect current harness/session/control contracts and feature map. Pin a commit and fixture versions. Record legacy behavior, permissions and supported target matrix. Define the smallest offline Pi run and product cut. |
| S1 · Contract and store | S0 | Rust core owner: proposed engine/core, engine/protocol and engine/store. Type errors, state machine, durable admission/receipts, generation fencing, snapshots and event cursors, separate pilot schema. Specify invariants and fault tests before making a client rely on them. |
| S2 · Engine process and CLI | S1 | Local runtime owner: proposed engine/cli and engine/transport. Explicit launch, single profile owner, portable reconnectable transport, doctor, stable CLI output, cleanup hooks. Demonstrate a second CLI can reconnect without its own engine. |
| S3 · Pi worker and supervision | S1, S2 | Harness bridge owner: proposed engine/runner plus existing TS adapter bridge. Reuse offline fixture; wire lifecycle, permissions, captured output, stop and reconciliation; never duplicate provider logic. Verify Rust/worker conformance from packed artifacts. |
| S4 · Package + fault test gate | S2, S3 | Release/QA owner. Clean Linux and Windows install proofs, no Electron, checksums and version manifest, process/load bounds and no legacy-state mutation. ENG-01 through ENG-09 plus ENG-12/13 are the offline baseline. If Voxy transport is unsupported, record it separately. |
| S5 · Windows live, then Linux | S4 | Provider adapter owner with owner-operated sign-in; Claude Code and Antigravity readiness/provenance, eliminate unintended routes, one live turn and reopen. Windowless CLI; no unattended jobs. Track each target independently with ENG-10/11. |
| S6 · First consumers (later) | S4 and route-specific S5 as applicable | Add a thin desktop opt-in client and synthetic Bot handoff first; propose external vstack evidence attachment using the contract, not internal plugin loading. Publish compatibility once a second client is demonstrated. |
| S7 · Qualified VM/remote runner (later) | S4 plus separate product/security sign-off | Add runner readiness, identity binding, workspace and credential isolation, real stop/recovery and opt-in deployment. Hyper-V only where supported; no silent host fallback. No blanket subscription eligibility claims. |

**Packaging default:** package a native binary and any approved bridge as an explicit platform artifact, with checksum, version manifest, protocol version, adapter compatibility and a list of external dependencies. If the worker needs Node or an official vendor CLI, doctor detects the approved version/path; no surprise installer, self-updater, downloaded shim or auto sign-in in v1. Use a disposable test profile for clean-host proof. Signing/notarization for public releases is a later release gate, not grounds to bypass a host's trust policy during testing.

**Rollback:** Disable or stop the opt-in engine, reconcile and stop only its known workers, and keep its journal inspectable/exportable. Legacy clients keep their existing data and execution semantics. Never migrate legacy state automatically, copy secrets back, or resume a pilot attempt through old desktop state by guesswork.

## 9. Non-goals and open gates

**Out of scope:** Electron/Tauri/Rune rewrite; changing existing desktop IPC or local/remote MCP; replacing provider harnesses with Rust; bundled login and universal token broker; persistent system daemon; hypervisor install; third-party plugin/Rust ABI; public multi-tenant endpoints; unmanaged background Bot actions; auto-merge, deployment and broad repo mutation. Live provider support is not an entitlement inherited from another surface. Opacity of a provider subscription plan remains a qualification issue, not an excuse for token copying.

**Implementation checks, not new product decisions:**
- Confirm exact target capability and local endpoint support during S0/S2. The portable transport default can be replaced by an alternative that passes the same lifecycle, permissions and packaging checks. Do not loosen environment policy.
- Confirm current provider terms, CLI versions and route evidence when running S5; separate authenticated capability from approval to automate. Do not infer future support from a previous desktop smoke.
- If an adapter cannot prove effective auth route, native resume, or child termination, expose that capability as unknown/unsupported and hold the corresponding acceptance item.
- Public compatibility guarantees, long-term transcript retention, Linux cloud secret-entry UX, Hyper-V provisioning and deployment policy, multi-user isolation, and unattended subscription features each require separate sign-off if pursued.

## 10. Existing references

- [Vocs Code architecture and normalized harness events](https://github.com/vocsong/VocsCode/blob/develop/docs/ARCHITECTURE.md)
- [Existing local CLI preview](https://github.com/vocsong/VocsCode/blob/bc72102bcb5cf8d988581fcfd51d5b8e36325d53/docs/LOCAL-CONTROL.md) and [remote controller contract](https://github.com/vocsong/VocsCode/blob/bc72102bcb5cf8d988581fcfd51d5b8e36325d53/docs/CONTROL-MCP.md)
- [Existing control journal](https://github.com/vocsong/VocsCode/blob/bc72102bcb5cf8d988581fcfd51d5b8e36325d53/src/main/control/journal.ts) and [offline Pi background parity fixture](https://github.com/vocsong/VocsCode/blob/c0d9527d52d0c5a8e7e5773672bcb16a2608f634/tests/pi-background-parity.integration.test.ts)
- [Vocs Bots spec](https://github.com/vocsong/VocsCode/blob/develop/docs/specs/2026-12-04-vocs-bots.md) and [gated preview #914](https://github.com/vocsong/VocsCode/pull/914)
- [Antigravity readiness probe](https://github.com/vocsong/VocsCode/blob/bc72102bcb5cf8d988581fcfd51d5b8e36325d53/src/main/harness/antigravity.ts), [desktop live evidence #663](https://github.com/vocsong/VocsCode/pull/663), and [official ACP/headless sign-in](https://antigravity.google/docs/ide/extensions/acp/)
- [Claude subscription provenance](https://github.com/vocsong/VocsCode/blob/bc72102bcb5cf8d988581fcfd51d5b8e36325d53/src/main/harness/claude-subscription.ts), [Claude Code authentication](https://code.claude.com/docs/en/authentication), and [Codex auth](https://learn.chatgpt.com/docs/auth#login-on-headless-devices)
- [vstack external verification integration](https://github.com/vocsong/vstack/blob/main/docs/vocs-code-integration.md)

**Implementer starting point:** Start with S0 and the smallest S1–S3 vertical slice. Deliver an observable offline Session, not a polished CLI or plugin system. Publish the acceptance report by case, then proceed to the clean-machine and provider gates in order. No live sign-in or repository rollout is needed to start the offline work.

## 11. Review amendments

Findings from checking this spec and draft PR 920 against the code. Where an amendment and an earlier section disagree, the amendment wins. Terms are in the [glossary](../GLOSSARY.md#vocs-engine).

| ID | Amendment | Why |
|---|---|---|
| A01 | **Sequence and revision are separate.** `seq` numbers every event in an Engine Session. `revision` changes on Session creation or supersession, turn admission, controller changes, approval opening or closing, a stop request, a terminal or unknown outcome, reconciliation, and `writer.started`, `writer.stopped` or `writer.reconciled`. `turn.submit` and `controller.*` take `expected_revision`. `session.stop` takes only the controller generation and is idempotent per attempt. `approval.decide` binds to the approval ID and attempt, not the Session revision. | With one counter, any worker event invalidates the controller's view. PR 920 rejects a stop when one worker event lands first; with transcript events a stop could never be admitted. |
| A02 | **Dispatch can fail.** The lifecycle is admitted → starting → running. An attempt can end `failed` from admitted or starting with a dispatch reason. An observation about an attempt already admitted is never refused because a limit was reached; limits refuse new admissions. | PR 920 cannot record a worker that never starts, and its record cap can strand an admitted attempt. |
| A03 | **`session.reconcile` resolves unknown.** The current controller records what the owner established about an unknown attempt: `interrupted` with a reason, and whether its writer is confirmed stopped. It never records completion. A successor on the same workspace needs `writer_stopped: confirmed`. | Unknown otherwise has no exit except a worker observation that may never arrive. |
| A04 | **The store holds facts, not commands.** Sessions, attempts, operations with receipts, controllers, grants, approvals, workspaces and events are rows written in the admission transaction. Opening a database reads state; it never re-runs stored requests through the current rules. One database per profile holds many Sessions. Schema changes are forward migrations. | PR 920 replays a command log through the reducer, so a rule change makes existing databases unreadable, and it stores one Session per file. |
| A05 | **Events carry an actor and engine time.** Every event records the client or worker that caused it and a timestamp from an injectable clock. | The owner-local trail in section 6 and counters such as approval wait time need both. |
| A06 | **Identifiers.** The engine issues opaque string IDs for Sessions, operations, approvals and attempts. A client supplies an `intent_id` of at most 200 characters. An exact retry is recognised by comparing the stored canonical request, so no hash is needed. | Section 4's examples already use string IDs; PR 920 uses per-Session counters. |
| A07 | **The worker protocol is part of the contract.** The engine and a worker exchange versioned NDJSON on the worker's stdin and stdout; stderr carries diagnostics. The engine issues approval IDs; the worker keeps its harness's own dialog handle private. See [Worker protocol](#worker-protocol). | Today `approval.request` events are produced by the desktop's session manager, not by the adapter, so a headless worker needs its own host for them. |
| A08 | **Engine checks are first-class.** The check policy (`.vstack/policy.json`) gets an `engine/**` rule whose commands run through a Node wrapper, with `static.engine` and `offline.engine` IDs that need a Rust toolchain. Policy changes are held for the owner, so the rule lands as its own change; until then the engine workflow runs the same wrapper on every engine pull request. The engine workflow stays separate from the release-gating CI workflow until the engine ships. | Without a rule the planner treats every engine file as unmapped and requires only the JavaScript checks. |
| A09 | **One pinned toolchain.** `engine/rust-toolchain.toml` pins the toolchain for developers and CI. | PR 920 repeats `+1.89.0` in every workflow step. 1.89 is the minimum `rusqlite` supports. |
| A10 | **A writer is fenced separately from an attempt.** Commit the writer intent before launch and fence it on channel loss or recovery until termination is confirmed. Writers are numbered per Session, and a report about a replaced or cleared writer is recorded as `writer.report_ignored` without changing the fence. A writer-only reconciliation records `writer.reconciled`. `session.stop_worker` ends an idle Session's worker; `session.stop` ends an attempt. A client must read the current revision before each `turn.submit`. | A terminal turn does not prove a worker or its process tree has stopped. |
| A11 | **S4 scope.** S4 follows S3d as well as S3c (so it runs after S3d, not in parallel with it as the slice order below says), because the package carries the readiness probe and ENG-09 is in its baseline. Besides the packaging script, workflow jobs and `docs/ENGINE.md`, it owns: the self-contained worker build (`scripts/build-engine-worker.mjs`, every npm dependency inlined, the Cursor SDK stubbed, anything else left external failing the build) and the direct Pi adapter import in `src/engine-worker/index.ts`; the CLI's refusal of state or a Job workspace inside a desktop profile, failing closed when no profile root can be located; and `engine-check.mjs --package`, which runs the CLI suites against a package. It also closes three S3d follow-ups: the readiness cleanup cap moves into a tested `probe_limits` helper, the "no `version` on local checks" rule gets its test, and `doctor` accepts a probe completion from the millisecond the command started (the packaged release binary on Linux finished a failing probe within it, so the CLI waited for the next refresh). | Integrated acceptance must run from the packaged artifact (test seams), and ENG-08 needs an enforced boundary, not advice. |
| A12 | **Digests are SHA-256 through `sha2`.** The owner approved the RustCrypto `sha2` crate on 9 December 2026 (see [Dependencies](#dependencies)). Engine digests are written `sha256:` followed by 64 lowercase hex characters. The first slice that computes a digest adds the crate and pins the version current then; until that slice no engine crate depends on it. The approval covers `sha2` and the dependencies it resolves to at that pin, and a later bump that adds a crate needs a new approval. A06 is unchanged: an exact retry still compares the stored canonical request. | Request digests, evidence digests and content-addressed artifacts arrive with guest evidence export, and comparing canonical requests cannot name content across a boundary. SHA-256 is what the package checksums and OCI digests already use. |

## 12. Implementation plan

### Baselines

- **Pinned commit:** `bc72102b`. Node 22.19 or later. Pi SDK 1.8.0, installed outside the repository and located as the existing Pi SDK proofs do.
- **Offline fixture:** the scripted Pi provider in `tests/fixtures/pi-scripted-provider.mjs`, loaded from an isolated Pi profile as `tests/pi-background-parity.integration.test.ts` does. The user message is the script; a tool call is held at an approval and released by a decision.
- **Adapter boundary:** harness adapters import no Electron code, which `scripts/check-imports.mjs` enforces. The Pi adapter always runs Pi as a child process over stdio. No plain-Node build of main-process code exists yet, and no test starts the Pi adapter against a real offline Pi outside Electron.
- **Legacy contracts left alone:** the read-only local CLI preview (a per-grant Windows named pipe, no receipts) and the remote controller's `control.json` journal (operations keyed by controller, account, admission window, method and idempotency key).

### Worker protocol

Engine to worker: `start` (attempt ID, Session kind, workspace, permission mode, native reference for resume), `turn` (input), `approval.decision` (worker approval handle, `allow_once` or `deny`), `stop`.

Worker to engine: `ready` (adapter and runtime versions), `event` (one normalized `SessionEvent`), `approval.requested` (worker approval handle and the request), `native_ref` (opaque adapter state to store), `turn.finished` (`completed`, `failed` or `cancelled`, with a reason), `fatal` (code and message). Before `ready` the worker may send only `event` and `native_ref` lines; a `fatal` before `ready` is a start failure, and any other message before `ready` is a protocol violation.

Every line carries `v`. An unknown type or version ends the attempt as `failed`; it is never ignored.

### Dependencies

All are Rust crates used only by the engine. None enters the Electron app, and no npm dependency is added. The owner approved this list on 6 December 2026 and added `sha2` on 9 December 2026 (A12); any other crate needs a new approval.

| Crate | Used by | Purpose |
|---|---|---|
| `rusqlite` with bundled SQLite | store | Transactional storage (section 4). Already in PR 920. |
| `serde`, `serde_json` | protocol, worker protocol, CLI output | The JSON contract. |
| `getrandom` | engine process | Unpredictable IDs and grant tokens. |
| `windows-sys` (Windows only) | transport, runner | Owner, ACL and drive-type checks on the state directory; Job Objects to end a worker's process tree. Needs `unsafe` in two small modules; every other crate forbids it. |
| `rustix` (Unix only) | transport, runner | Effective user ID and process-group signals without `unsafe`. |
| `sha2` | the crates that compute digests, from the first digest-bearing slice | SHA-256 for request digests, evidence digests and content-addressed artifacts (A12). Pure Rust with no build script; uses `unsafe` internally for its CPU-accelerated backends, as `rusqlite` does for SQLite. Not yet in `engine/Cargo.toml`. |

No async runtime or argument parser. `sha2` is the only hashing crate.

### Slices

| id | slice | depends on | owns | acceptance | layers |
|---|---|---|---|---|---|
| S0 | Spec, glossary and baselines | — | `docs/specs/2026-12-06-vocs-engine.md`, `docs/GLOSSARY.md` | Doc links resolve | L0 |
| S1a | Workspace skeleton, core state machine, protocol v1, repo gates | S0 | `engine/Cargo.*`, `engine/rust-toolchain.toml`, `engine/core/**`, `engine/protocol/**`, manifests of the other crates, `scripts/engine-check.mjs`, `.github/workflows/engine-core.yml` | Reducer cases from PR 920 plus A01–A03 and A05–A06; golden JSON for every operation and error code; ENG-13 at the reducer | L0 L1 |
| S3a | Node worker for the offline Pi adapter | S0 | `src/engine-worker/**`, its build config and tests | A plain-Node child runs one scripted turn with a tool approval, allow and deny, and emits the worker protocol | L0 L1 |
| S1b | SQLite store | S1a | `engine/store/**` | ENG-05; duplicate receipt; cross-process single writer; migration; foreign file refused | L0 L1 |
| S1c | Writer fence, private native reference, and readiness replies | S1b | `engine/core/**`, `engine/protocol/**`, `engine/store/**` | Writer recovery and reconciliation; private native reference; wire goldens | L0 L1 |
| S2a | File-mailbox transport and private state directory | S1a | `engine/transport/**` | Atomic publish and reply; rejects network, redirected, foreign-owned and oversized input (part of ENG-07) | L0 L1 |
| S3b | Runner: worker supervision and process tree | S1a | `engine/runner/**` | ENG-06 with a disposable descendant | L0 L1 |
| S2b | Engine process and CLI | S1c, S2a, S3b | `engine/cli/**`, `session.stop_worker` additions in core, protocol and store | ENG-03 with a fixture worker, ENG-04, ENG-07, ENG-12, ENG-13 | L0 L1 |
| S3c | Offline Pi through the engine | S2b, S3a | CLI wiring, integration tests | ENG-02; ENG-03 with a real disposable write, allow and deny | L0 L1 |
| S3d | Provider readiness in `runner.doctor` | S3c | `src/engine-worker/**`, `src/main/harness/claude-auth-status.ts` and its desktop caller, `engine/{protocol,runner,cli}/**` (readiness), `tests/{claude-auth-status,engine-worker-doctor}.test.ts`, `tests/fixtures/engine-doctor/**`, `scripts/engine-check.mjs`, `engine/README.md`, opt-in line in `docs/TESTING.md` | ENG-09 | L0 L1 |
| S4 | Package, clean-host smoke and acceptance report | S3c | packaging script, workflow jobs, `docs/ENGINE.md` | ENG-01 on Windows and Linux runners; ENG-08; the report by case | L0 L1 |
| S5 | Live providers, Windows then Linux | S4, S3d, owner authorization per section 5 | runbook evidence | ENG-10, ENG-11 | live |

Ready first: S0. Then in parallel: S1a, S3a. Then in parallel: S1b, S2a, S3b. Then S1c, S2b, S3c, then in parallel: S3d, S4. S5 is a rollout gate owned by the owner.

S6 and S7 in section 8 stay later work with their own sign-off.

- [x] S0 Spec, glossary and baselines (this specification)
- [x] S1a Workspace skeleton, core state machine, protocol v1, repo gates (PR 924)
- [x] S3a Node worker for the offline Pi adapter (PR 923)
- [x] S1b SQLite store (PR 925)
- [x] S1c Writer fence, private native reference, and readiness replies (PR 925)
- [x] S2a File-mailbox transport and private state directory (PR 925)
- [x] S3b Runner: worker supervision and process tree (PR 925)
- [x] S2b Engine process and CLI (PR 925)
- [x] S3c Offline Pi through the engine (PR 927)
- [x] S3d Provider readiness in `runner.doctor` (PR 931)
- [x] S4 Package, clean-host smoke and acceptance report (PR 939; the report is in [docs/ENGINE.md](../ENGINE.md))
- [ ] S5 Live providers (owner gate). Not started. The worker runs Pi SDK turns only (`src/engine-worker/host.ts`), so S5 first needs Claude Code and Antigravity turn adapters in the worker; the readiness probes from S3d are already there. Owner decision, 9 December 2026: build those adapters after the guest engine package (ecosystem phase ECO-P4) is planned and before its first slice, then run the live verification runbook in section 5 on VOCS-PC, and on clean Linux after that.

### Test seams

- **Reducer** (`engine/core`): every control rule, as pure tests with an injected clock. Misses storage and process behaviour.
- **Store**: admission transactions and recovery, with injected failures and a child process that exits without unwinding. Misses power loss, which stays unqualified.
- **Packaged CLI against a fixture worker**: the highest seam for ENG-03 to ENG-07, ENG-12 and ENG-13. Deterministic, no Pi needed.
- **Packaged CLI against the Pi worker**: ENG-02 and the real-write half of ENG-03. Needs the Pi SDK; a run without it reports skipped, never passed.
- **Integrated acceptance** (owner: S4): the offline cases ENG-01 to ENG-09, ENG-12 and ENG-13 from the packaged artifact on a Windows and a Linux runner, recorded by case.

### Open

Nothing. Draft PR 920 is superseded by S1a, which starts from its head so the reducer tests carry over.
