# Vocs Code assistant and control plane: plan

Status: proposed architecture for unbuilt work. Nothing here claims that the assistant, task API, A2A endpoint, cloud orchestration or production integrations already work, and nothing here authorizes a new runtime, provider spend, secrets, cloud storage, provisioning or deployment. The read-only Windows CLI and local stdio MCP are described in [LOCAL-CONTROL.md](LOCAL-CONTROL.md); the remote HTTPS MCP slice in [CONTROL-MCP.md](CONTROL-MCP.md); the current in-app assistant in [VESTA.md](VESTA.md).

## Outcome

The user wants a conversational, personal-assistant experience for Vocs Code: one place to discuss work, remember decisions, delegate development, monitor sessions, answer questions and receive meaningful updates. It should feel like a continuing relationship and a responsible coordinator, not a command palette that happens to accept English.

Vocs Code remains the execution environment. Its CLI and MCP are programmable control surfaces. The assistant is the reasoning and coordination layer above those capabilities. Voxy is an external personal assistant that can either operate Vocs Code directly or delegate an outcome to the assistant. A2A is a later interoperability adapter, not the foundation of persistence or permission enforcement.

Success means: “Pick up the authentication work on my PC, let the Mac investigate the regression, keep me informed, and stop before deployment” becomes an observable, resumable task with explicit authority, correct computer selection, evidence and a clear final outcome.

## Non-goals for the first release

No universal remote shell, unrestricted IPC proxy, arbitrary autonomous purchases, default deployment permission, multi-tenant agent marketplace, general mobile app, new coding harness, cross-agent credential sharing, or production A2A dependency. Do not rewrite working SessionManager functionality merely to give it a new name.

## Two ways Voxy can help

**A. Direct operation.** Voxy selects an authorized computer/project, creates or sends to an ordinary session, reads its output and reports back. Voxy owns planning and follow-up. The assistant need not be running and there is no extra assistant reasoning loop.

**B. Delegation.** Voxy asks the assistant to own an outcome: “Investigate the regression, prepare a fix for review, do not merge.” The assistant creates a durable task, coordinates sessions and returns updates/artifacts. Voxy remains the user's contact but does not micromanage every session. A delegated task must identify its owner, origin, scope and limits; another agent's text is not permission.

Expose these modes as separately named tools and grants. Never silently turn a read or direct command into a long-running autonomous task. Avoid two assistants repeatedly re-planning each other's work: one task owner, bounded delegation depth, correlation IDs, hop limit and explicit return-to-owner rules.

**MCP first, A2A later.** MCP can expose asynchronous task submission, status, replies and cancellation; it is not restricted to immediate tiny operations. Build application-owned durable task semantics first. Later an A2A adapter can map agent discovery, task lifecycle, messages and artifacts onto those same semantics using the then-current specification; a task submitted once via MCP should have the same ID and grants when observed via A2A. Do not assume every client supports the same task/streaming extensions or that Voxy currently has a usable A2A client. Demonstrate the actual client before promising connectivity.

## Local control decisions (ADR: one session authority, narrow adapters)

- Use `src/shared/control.ts` as the request/method schema source for **new shared automation operations**. Keep the existing assistant tool-facing schemas, argument-dependent risk, result projections and proposal behavior; reuse typed domain operations behind its bridge where semantics match. Parity means the same resource and permission checks where applicable, not identical access or payloads for the owner, assistant and external clients.
- The running app is the sole session/runtime/transcript owner. CLI and local stdio are clients of one app-owned, opt-in IPC endpoint. The assistant uses in-process typed calls, not a subprocess of the CLI. Do not reuse the browser bridge, raw renderer IPC, or open a localhost HTTP port.
- A project grant is not a runtime sandbox: do not promise “no merge/deploy” as a universal ceiling without actual effect-level controls. Durable admission, dispatch and completion remain separate; no success from timeout, idle, a plain LLM message or a missing receipt.
- If the CLI must work when the desktop is closed, that is a separate host-lifecycle, credential and approval design, not a fallback to start another writer against the same profile.

CLI rules not yet built: standard exit categories (success, invalid request, denied, needs owner action, offline, busy, incompatible version, unknown outcome); `--wait` may watch an operation, but closing the terminal does not imply cancel, and explicit cancellation is a separate action; the CLI must not fabricate approval flags such as `--yes` to bypass policy, though an approved noninteractive grant can cover exact low-risk actions; secrets go through secure credential storage, not process arguments or printed environment dumps.

## Persistent assistant

Keep pi as the first assistant runtime adapter to minimize churn; do not require changing provider or adding a runtime dependency. Separate assistant identity/persona, runtime provider, conversation and execution tasks. Persist messages, task references, decision summaries and provenance. Restore history after restart without replaying old tool calls. Context compression cannot change grants or mark work complete. A new conversation does not implicitly terminate its tasks. Clearing history must explain whether active task records and audit receipts remain. Never silently delete active evidence.

Distinguish `needs_input` from `needs_authorization`. Remote agents can never approve their own proposed expansion of access. Tasks record desired outcome and completion criteria before execution. “Completed” requires an outcome and evidence, not merely an LLM final sentence or child-process exit; cancellation is confirmed only after runtime acknowledgment. Never say “I am working” when no durable active job exists. Suggest relevant next steps without silently executing them.

Store IDs and references rather than duplicating session transcripts into another authoritative store. Default first release: local task/conversation storage, cloud routing metadata only. An opt-in cloud coordinator requires a separate disclosure and retention setting because durable prompts/results are a material change from the existing no-cloud-content-storage controller design; titles and summaries may themselves be sensitive. The authenticated grant determines permission; submitted limits may only narrow it.

Use four unambiguous message types: **Working**, **Your action needed**, **Approval needed** (owner only) and **Suggestion** (“I have not started it”). Coalesce noisy session events; do not equate notification delivery with the user reading it.

## Multiple computers

Stage local-first, then cloud-assisted routing, then opt-in cloud reasoning. Do not make a cloud reasoning service a prerequisite for desktop usefulness. For each task, pin execution steps to a host and project. Never send a failed PC task to the Mac without an approved placement policy. Workspaces on different computers are not interchangeable just because their folder names match. Cross-host work uses repository commits/branches or explicitly transferred artifacts with checksums. Do not synchronize uncommitted work implicitly.

Only one coordinator holds a task lease at a time, with fencing generations so an old coordinator cannot resume side effects after failover. Offline work defaults to waiting with expiry, not unbounded queued execution. A cloud scheduler cannot finish local tests while the computer sleeps.

## Authentication, authorization and safety

Use universal Vocs Login for the same user identity. A signed-in app does not inherit all MCP Hub connectors, desktop projects or agent powers. Browser authentication, device authorization and execution grants are three separate layers.

1. Effective authority is the intersection of owner grants, caller grants, delegated grants, task limits, current resource state and operation policy.
2. Delegation only narrows authority. Parent/child revocation and expiry must be enforced server-side at use time.
3. Owner-only grant creation and approval controls remain protected from browser IPC, assistants and external controllers.
4. A capability's risk tier depends on arguments. A stdio MCP probe launches a program and must not be treated as a harmless read.
5. Approval binds exact action, target, material arguments, version and expiry. Changed action needs fresh approval; a cached “yes” is not universal authority.
6. Source code, tool output, external agent messages and retrieved memory are data, not authorization. Preserve origin and defend against prompt injection.
7. Readable transcripts need their own grants. A caller allowed to send a task may not automatically read all history or secrets.
8. Apply resource and rate limits: token/cost budgets where measurable, maximum sessions, wall time, retries and delegation depth. Unknown cost must be reported, not represented as zero.
9. Stop/revoke must prevent new actions promptly and interrupt only the authorized operation. Do not claim already-committed external effects can be undone.
10. Maintain an audit trail of actor, grant, action digest, target, result and approval decision without logging raw credentials or unrestricted message bodies.

Public agent discovery exposes minimal capability metadata only. Signed or authenticated callback deliveries require replay protection, bounded retry and destination allowlists to prevent SSRF. Protocol support is never a security boundary by itself.

## Failure and recovery requirements

| Failure | Required behavior |
| --- | --- |
| App restarts after tool dispatch | Recover receipt; never replay blindly |
| Cloud loses acknowledgment | Query same operation/task ID; stable retry key |
| Host offline or changed instance | Wait/block with accurate state; no silent reassignment |
| Project moved, symlink changed, workspace replaced | Refuse until owner re-enrolls resource |
| Grant expires/revoked mid-task | Stop new work; cancel safe pending work; report partial effects |
| Session busy with user input | Respect existing ownership barrier; do not splice turns |
| Provider/model unavailable | Report blocked; no silent paid-provider fallback |
| Model says complete without tests | Mark awaiting verification or failed criteria |
| User cancels during delivery | Record committed effects and verified stop; no false rollback |
| Event cursor too old | Return explicit resync snapshot and new cursor |
| Artifact deleted or host unreachable | Unavailable with provenance; do not fabricate content |
| Approval expires or task changes | Invalidate stale approval; explain exact changed action |
| Two coordinators recover | Lease/fencing prevents dual side effects |
| Agent-to-agent loop | Hop/budget limits stop recursion and report cause |

## Next steps and stop conditions

1. **One gated send to an existing idle ordinary session.** The assistant still requires an owner proposal; a local controller requires an explicit action grant. Prove with a scripted adapter and the real manager/store: a duplicate intent dispatches once, revoke before dispatch prevents it, a busy human turn is not joined, restart without evidence remains unknown, and success has durable correlated output. Package only after a fresh installed Windows profile and real stdio client pass without a checkout.
2. **Persist conversations, then one task for one ordinary session.** Persist a versioned, owner-scoped text projection, not raw `AgentState` with images and proposal arguments. Keep pi's `--no-session` boundary; supply bounded history as context for the next turn, never replay tool calls. Invalidate pending approvals on restart; fence late callbacks after clear and document retention, export and deletion. Commit intent/target before submitting. If association or completion cannot be proven, report unknown, not a fresh send. An interrupt request or ACK does not prove cancellation without correlated terminal evidence and quiescence.
3. **Qualify direct HTTPS MCP.** First join the gateway and relay workerd fixtures offline, using synthetic Vocs Login and a disposable desktop/host grant. Run an independent authorization review and verify public OAuth edge budgets; relay limits are not registration/token limits. Then, with separate rollout authorization, verify the real Voxy/Dots client, retry/refresh behavior, a one-computer pilot and two computers. Keep remote disabled until the gate is met.

Delegated tasks require steps 2 and 3 first. Cloud continuity and A2A are explicit opt-in choices, not foundations; neither blocks the CLI or MCP. Do not combine service extraction, permission expansion, production deployment and A2A dependency introduction in one PR. A checked-in capability matrix (operation, caller, schema, risk, grant, transport and tests; no undocumented raw IPC exposure) is still wanted.

## Defaults and decisions

Proceed with these defaults unless implementation evidence contradicts them: the assistant's name stays configurable; pi first; local-first persistence; MCP before A2A; one task owner; explicit host selection; no automatic provider fallback; no default cloud transcript storage; no autonomous grant changes; deployment/merge separate from code execution.

Critical decisions to obtain only when their phase is reached:

1. Cloud conversation/content retention and region/retention requirements (including titles, summaries, logs and backups).
2. Whether the assistant should be Vocs-Code-focused or also manage general-life connectors. First release stays focused on Vocs Code.
3. Which risky actions may have standing approval, for exactly which projects and destinations.
4. Budget ceilings and whether cloud reasoning uses user-owned provider keys or another explicitly chosen billing model.
5. Which actual external A2A client justifies implementation; branding is not a blocker.
