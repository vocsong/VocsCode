# Context Engineering Engine

**Status:** Proposed · 8 December 2026 · split out of the Vocs Ecosystem master specification v0.3.0 (its Appendix H) and checked against the repository at `9c8a95f9` · amendments in [H18](#h18-review-amendments), plan in [H19](#h19-implementation-plan) · tracked in [VocsCode · Issue 942](https://github.com/vocsong/VocsCode/issues/942)  
**Scope:** Pi SDK sessions in Vocs Code Desktop first. This document does not authorize live provider spend, context mutation for existing sessions, a new runtime dependency or any Vocs Bots change.  
**Primary experimental runtime:** Pi SDK · **Initial reference model:** Gemini 4 Neon through a supported provider route · **External reference harness:** Google Antigravity

This is the component specification for context engineering in Vocs Code: the Context Inspector, the Context Engineering Engine and the Context Lab. The ecosystem-wide rules it sits under are in the Vocs Ecosystem master specification (chapter 12 and section 20.3), kept in the private `vocsong/vocs.io` repository at `docs/architecture/ECOSYSTEM.md`.

How to read it:

- Section numbers keep the master specification's `H` prefix, so its references (H4, H14 and so on) still resolve here.
- A bare chapter number such as 12.7 refers to the master specification.
- Where an amendment in H18 and an earlier section disagree, the amendment wins.
- Milestones are `CTX-M0` to `CTX-M9`. The master specification's v0.3.0 text called them M0 to M9.

---

## H0. Instructions for the implementing agent

This document is the implementation plan for adding first-class context engineering capabilities to Vocs Code. It is not a request to replace Pi, rewrite all harnesses, or copy Google's proprietary harness. Implement the design incrementally and validate each change empirically.

1. Read the current repository's `AGENTS.md`, architecture, conventions, testing guidance, VStack policy, relevant wiki pages and current source before editing. Use GitNexus for symbol and blast-radius discovery, but verify against the working tree. The repository may have evolved since this specification was written.
2. Establish the existing Pi CLI and Pi SDK behavior first. Confirm the exact installed SDK version, supported extension hooks, event order, provider serialization and compaction APIs using the actual pinned package and a deterministic test provider.
3. Deliver **CTX-M0–CTX-M2 (read-only instrumentation and reproducible baseline)** before implementing any behavior-changing context optimization. Keep the first implementation PR narrowly scoped. Then proceed through the remaining milestones only when their prerequisite verification gates pass.
4. Preserve the default runtime, existing project trust, permissions, credential handling, session histories, approval flows, model selection, normalized events and current behavior of all unmodified sessions. No silent runtime/model fallback, no global experimental defaults, no unapproved runtime dependency.
5. Use feature flags and versioned profiles; make each new optimization independently switchable. Do not bundle several optimizations into an untestable change.
6. Write regression tests and relevant E2E tests alongside behavior changes. Run `vstack plan` and the checks specified by the repository. Report the actual checks, results and any live experiments that could not run.
7. Treat this document's proposed paths, schemas, budgets and UI layouts as design targets, not authoritative existing APIs. Reuse existing components and conventions where possible; document deviations and why they are necessary.
8. Keep the implementation in the existing Vocs Code repository. Do not modify Vocs Bots runtime or unrelated features in the initial milestones. Do not push credentials, private traces, fixture secrets or benchmark worktrees to a repository.

**First deliverable:** a read-only, opt-in Pi SDK Context Inspector that proves observation does not change model requests, plus a baseline experiment plan and machine-readable trace format. The first PR should not enable context mutation.

## H1. Executive proposal

### H1.1 Motivation

The same model can exhibit materially different agentic behavior depending on its harness: what context it receives, how tools are exposed, how previous work is retained, when history is compacted, and how execution is coordinated. Google's Antigravity is a useful research reference. Its documentation exposes context-category inspection, on-demand compaction, and checkpointing; community reverse engineering of an earlier Antigravity version identifies modular prompt templates, dynamic reminders, knowledge retrieval and subagent handoffs.

The hypothesis to test is that a significant portion of Gemini 4 Neon's apparent agentic effectiveness may arise from context engineering and model–harness alignment, rather than model intelligence alone. It is also plausible that an alternative harness can match or outperform Antigravity with better efficiency or more suitable tools.

**This hypothesis is not established.** Different tools, model variants, routing, inference budgets, provider-side processing, authentication channels and benchmark timeouts can all affect outcomes. The aim is to isolate as many variables as possible and measure the effects of individual context strategies within Vocs Code.

### H1.2 Product concept

Build three coordinated capabilities:

| Capability | Purpose | First deliverable |
| --- | --- | --- |
| **Context Inspector** | Observe what is supplied to the model at each observable inference boundary, where it came from, and its cost in context | Read-only Pi SDK instrumentation and per-inference breakdown |
| **Context Engineering Engine** | Select, prioritize, compose, budget, compact and manage context safely | Versioned prompt profiles and a segment registry, followed by selective loading |
| **Context Lab** | Run controlled experiments and compare task outcomes across context strategies and harnesses | Reproducible runner and JSON reports, followed by UI |

Build the Inspector before changing context behavior. Build a minimal benchmark runner before the full Engine. Build the full Lab UI only after the underlying data and evaluation methods work.

### H1.3 Goals and non-goals

**Goals**

- Improve verified engineering task success, instruction adherence and consistency.
- Reduce irrelevant context, redundant tool output, unnecessary retrieval, input tokens and wasted latency without sacrificing correctness.
- Preserve task constraints and critical execution state across compaction, interruption, resume and fork.
- Improve observability of logical and provider-specific context composition, including tool schemas and prompt caching where measurable.
- Develop evidence-backed model-specific context profiles that can eventually serve both interactive sessions and Vocs Bots.
- Reuse existing intelligence, knowledge, memory, subagent, session and permission infrastructure.

**Non-goals for the initial implementation**

- Reverse-engineer or bypass Google's service, authentication or proprietary inference internals.
- Claim access to hidden provider-side prompts, undisclosed model reasoning or full context for closed harnesses.
- Replace native harnesses or force them to adopt Pi's context format.
- Rewrite the intelligence/knowledge architecture, add a vector database without demonstrated need, or create a second source of truth for memory.
- Automatically change Vocs Bots or its orchestration architecture.
- Create a new credential store, proxy subscription credentials, or enable unsupported model access.
- Enable context mutation for existing sessions or all users by default.

## H2. Existing Vocs Code architecture and integration seams

The `develop` branch was inspected during proposal preparation. The following existing files and documents are relevant. Reconfirm their current names, signatures and responsibilities before implementation.

| Existing component | Relevant location | Proposed integration |
| --- | --- | --- |
| App/session prompt composition | `src/main/harness/system-prompt.ts` | Preserve existing prompt output in native mode; expose individual source metadata; modular compiler in opt-in mode |
| Canonical project instructions | `src/main/harness/project-instructions.ts` | Respect native discovery, scope and precedence; avoid duplicate injection; token budgeting |
| Pi adapter | `src/main/harness/pi.ts` | Normalize context events and correlate with usage and session lifecycle |
| Pi launch configuration | `src/main/harness/pi-launch.ts` | Load host-selected observer/optimizer extension and pass validated configuration through private launch mechanism |
| Pi SDK worker | `resources/pi/sdk-worker.mjs` | Primary experimental runtime, keep SDK outside Electron main process |
| SDK runtime resolution | `src/main/pi/sdk-runtime.ts` | Validate pinned SDK and extension API capabilities |
| Pi usage handling | `src/main/harness/pi-usage.ts` | Reuse usage accounting and provider cost estimates; per-inference correlation |
| Compaction controller | `src/main/session-compaction.ts` | Extend safe compaction policy and checkpoint retention without replacing controller |
| Compaction types/presets | `src/shared/compaction.ts`, shared types | Model-aware experimental thresholds and state reporting |
| Intelligence retrieval | `src/main/intelligence/retrieval.ts` | Scoped evidence retrieval, history search, memory recall |
| Intelligence scope | `src/main/intelligence/context.ts` | Enforce session, project, restricted and model-facing access |
| Knowledge/wiki | `src/main/knowledge/`, `docs/MEMORY.md` | Retrieve project intent and approved knowledge with provenance |
| Memory | `src/main/intelligence/memory-store.ts`, `docs/INTELLIGENCE.md` | Permission-scoped lessons/preferences and historical context |
| GitNexus | `src/main/mcp/gitnexus.ts` | On-demand code structure and impact analysis |
| Graphify / evidence | Existing intelligence services and Knowledge UI | Conceptual graph and evidence packets; reuse existing bounded compilation |
| Pi subagents | `resources/pi/vocs-code-subagents.ts` and sibling modules; `src/main/harness/pi-subagents.ts` | Structured task handoffs and bounded results, preserve existing approvals |
| Native loop | `src/main/harness/native/prompt.ts` and existing native drivers | Later integration when primary experiment is proven |
| Antigravity | `src/main/harness/antigravity.ts`, ACP integration | External native baseline; adapter-observable context only |
| Normalized events | Existing shared `SessionEvent` definitions and harness adapters | Common context event schema, avoid renderer harness-specific logic |
| Existing tests | `tests/fixtures/pi-scripted-provider.mjs`, `tests/pi-sdk-worker.test.ts`, `tests/context-compaction.test.ts`, `tests/formal-compaction-window.test.ts`, Pi E2E and subagent suites | Deterministic integration and regression test seams |

### H2.1 Relevant current implementation details

- Pi CLI (RPC) remains the default in the reviewed repository design. Pi SDK is selected per chat, uses a separate child process and the same Pi profile. The reviewed design pins SDK version 1.8.0; verify the current pin before implementation.
- Pi owns its credential loading and refresh. Vocs Code passes the profile location, not credentials. Do not copy credentials into settings, IPC, logs, trace storage or benchmark artifacts.
- `sessionAppendPrompt()` currently composes the app instruction layer, session append instructions and a knowledge digest. The digest is kept separately in session metadata to prevent accidental duplication after a fork. Preserve this behavior in native mode.
- Project instruction handling already recognizes `AGENTS.md`, `CLAUDE.md` and `.vocs-code/INSTRUCTIONS.md`, including harness-native differences. A harness that already loads instructions must not receive the same content a second time.
- Existing compaction logic coordinates manual and automatic compaction, including idle-boundary requests, native window synchronization, in-flight exclusion, retry and lifecycle handling. Preserve these properties.
- Existing intelligence services already compile bounded evidence packets, perform permission-scoped retrieval, and distinguish authoritative project rules, source code, project knowledge, history, personal memory and shared collections.
- Pi subagents have separate contexts but share a workspace. Child permissions inherit the parent session; context isolation is not filesystem isolation. Do not weaken existing approval checks or concurrency limits.
- The repository requires a normalized event stream, owner approval for new runtime dependencies, regression and affected E2E coverage for behavior changes, and verification using VStack.

### H2.2 Integration strategy by harness

| Runtime | Initial role | Observability and mutation capability |
| --- | --- | --- |
| Pi SDK | Primary experiment and implementation target | Rich extension hooks; inspect logical context and supported provider payloads; mutate only via explicitly enabled, tested hooks |
| Pi CLI | Compatibility baseline | Existing behavior remains unchanged; optional observer only after parity and compatibility are independently demonstrated |
| Vocs Native | Future controllable engine | Potentially full app-controlled composition; not part of MVP |
| Claude Code | Future supported integration | Use documented configuration, SDK/API or supported hooks; report unavailable internal details |
| Codex | Future supported integration | Use documented app-server/SDK/configuration surfaces; do not assume access to provider internals |
| Antigravity | External native baseline | Use supported CLI/ACP and documented controls; distinguish reported aggregate usage from reconstructed or unobservable content |

## H3. Target architecture

```mermaid
flowchart TD
    SM[Session Manager / User Task] --> CR
    GN[GitNexus / Working Tree] --> CR
    WK[Project Wiki / Graphify] --> CR
    MM[Scoped Memory / History] --> CR
    ST[Skills / MCP / Tools] --> CR
    subgraph CE[Context Engineering Engine]
        CR[Context Registry] --> CS[Context Selector]
        CS --> BA[Budget Allocator]
        BA --> PC[Prompt Compiler]
        PC --> LM[Lifecycle Manager / Checkpoints]
        LM --> RV[Request Validator]
    end
    RV --> HI[Harness Integration]
    HI --> PI[Pi SDK - primary]
    HI -. future .-> NT[Vocs Native]
    HI -. supported surfaces .-> CC[Claude / Codex]
    PI --> MI[Model Inference]
    NT --> MI
    CC --> MI
    MI --> EX[Tool Execution / Verification]
    EX --> SM
    HI --> CI[Context Inspector / Trace Store]
    MI --> CI
    CI --> CL[Context Lab / Evaluator]
    AG[Native Antigravity baseline] --> CL
    CL -. validated profiles .-> CE
```

The engine should be harness-aware. The shared policies, schemas, observability, experiment design and verification should be reusable without pretending that every harness permits arbitrary context control.

### H3.1 Component responsibilities

| Component | Responsibility |
| --- | --- |
| Context Registry | Identify segments, ownership, source, authority, trust, scope, provenance, retention and lifecycle |
| Context Selector | Retrieve and rank relevant context from existing services; deduplicate within authority boundaries |
| Budget Allocator | Calculate the effective working budget and reserve; allocate soft category targets and record overflow |
| Prompt Compiler | Compose supported prompt sections and evidence messages; preserve semantic roles and deterministic ordering |
| Lifecycle Manager | Decide when to refresh, keep, compact, evict or retrieve evidence; manage checkpoint references |
| Request Validator | Enforce permissions, message/tool protocol invariants, mandatory content and profile restrictions |
| Trace Store | Record metadata and optional explicitly approved content; retain versioned context snapshots and decisions |
| Context Inspector | Explain per-inference context composition, growth, differences, checkpoints and cache usage |
| Context Lab | Run repeatable tasks, evaluate outputs, compare strategies and generate profile evidence |

### H3.2 Ownership boundaries

- **Desktop host:** authoritative session identity, user settings, experiment profile selection, scope and access policy, storage, UI, benchmark orchestration.
- **Pi child process:** supported extension interception, live logical context and provider serialization observations, protocol-safe modifications when explicitly authorized.
- **Existing intelligence service:** retrieval and authorization. Access through a narrow existing or validated host-controlled gateway; do not import desktop-only services into a Pi child or accept agent-supplied scope as authority.
- **Harness/provider:** owns native execution, credentials, transport, provider-specific message rules and hidden provider state.
- **Evaluation process:** independent correctness checks and fixture setup; do not expose hidden answers to the agent.

## H4. Context Inspector

### H4.1 Requirement

For every observable model inference, not just user-visible turns, record the composition and evolution of the request. This includes tool-loop calls, compaction-related calls where observable, subagent calls with independent attribution, and failed/cancelled calls.

The first extension is read-only. It must not change any prompt, tool schema, context ordering, message, model, reasoning effort or execution decision. It must not log credentials or return a replacement payload.

### H4.2 Pi SDK interception points

The public Pi documentation describes the following candidate hooks. Confirm availability and exact signatures in the installed SDK version. Extension ordering matters: later handlers may transform the value, so an observer earlier in the chain is not necessarily a final observer.

| Boundary | Hook | Observation |
| --- | --- | --- |
| Turn initialization | `before_agent_start` | Initial rendered system instructions and prompt sections, user prompt metadata; no mutation |
| Logical messages | `context` | Conversation messages before system/tool state restoration; observe only |
| Full logical context | `context_with_system` | Full logical messages, including system/tool declarations and patches after context processing |
| Provider request | `before_provider_request` | Provider-specific serialized payload as exposed at that hook; do not replace it |
| Provider response | `after_provider_response` (if supported) | Status and timing only; do not capture headers |
| Assistant completion | `message_end` and existing usage path | Completion status, measured tokens, cost, latency and correlation |
| Tool lifecycle | Existing normalized events and supported tool lifecycle hooks | Tool identity, result size, duration, errors and permissions outcome |
| Compaction lifecycle | Confirm pinned SDK events and existing controller | Requested/started/completed/skipped/failed, before/after estimates and checkpoint references |

```mermaid
sequenceDiagram
    participant S as Session / Pi Runtime
    participant I as Context Observer
    participant P as Provider
    participant T as Local Trace Store
    S->>I: before_agent_start (turn metadata)
    S->>I: context (logical conversation)
    S->>I: context_with_system (logical full request)
    S->>I: before_provider_request (serialized payload if exposed)
    I-->>T: Bounded metadata snapshot / correlation
    S->>P: Original unmodified request
    P-->>S: Stream / completion / usage
    S->>I: Completion and usage event
    I-->>T: Finalize inference record
    Note over S,I: Repeat for each tool-loop inference
```

Notes:

- `context` excludes system messages. Pi restores its own prompt/tool state; a changed list can alter the way system state is reconstructed. Native mode must not return changed lists.
- `context_with_system` is a more powerful hook and can affect required system/tool declarations. Observe only in CTX-M1.
- `before_provider_request` sees provider-specific payloads; some stateful providers send only deltas and may retain earlier state remotely. Do not call this the complete effective model context unless the capability is established.
- Avoid `before_provider_headers` for trace content; authentication and other sensitive headers are explicitly out of scope.
- Use extension capability detection and an actual scripted-provider test to verify observation coverage and load ordering. If final payload coverage cannot be proved, label it as partial or unavailable.
- Avoid instrumenting raw token-by-token streams, making additional LLM calls, or introducing synchronous blocking I/O for routine trace observation.

### H4.3 Context categories and attribution

| Category | Examples |
| --- | --- |
| Harness system instructions | Pi/native built-in instructions |
| Application instructions | Vocs Code rules and append prompt |
| Model profile | Versioned model-specific guidance |
| Project instructions | AGENTS.md and scoped workspace instructions |
| Skills | Discovered descriptions and activated skill instructions |
| Tool schemas | Native tools, MCP definitions, Code Mode descriptions |
| Project knowledge | Wiki claims and Graphify evidence |
| Code intelligence | GitNexus findings and verified code references |
| Memory | Scoped memory, approved preferences and shared knowledge |
| User messages | Current and previous user requests |
| Assistant messages | Prior assistant text and supported protocol message parts |
| Tool results | File contents, terminal output, search results, artifacts |
| Checkpoints | Compacted history and deterministic task-state references |
| Task state | Explicit plans, acceptance criteria, pending work, child status |
| Media | Images/files or provider-specific media representations |
| Unattributed | Payload parts whose source cannot be reliably identified |

Attribution must distinguish `measured`, `estimated` and `unavailable`. Aggregate provider usage is not automatically an exact per-category count. Categories should be mutually exclusive where possible, and unassigned overhead should be explicitly reported. Avoid double-counting the same content at logical and transport stages.

### H4.4 Proposed trace schema

Use existing normalized session identifiers and event patterns. The following interfaces are conceptual; align names with the codebase.

```ts
type ObservationLevel = 'logical' | 'provider-payload' | 'adapter-only';
type TokenQuality = 'measured' | 'estimated' | 'unavailable';

interface CategoryUsage {
  category: ContextCategory;
  segments: number;
  estimatedTokens?: number;
  measuredTokens?: number;
  quality: TokenQuality;
  bytes?: number;
}

interface ContextInferenceTrace {
  schemaVersion: number;
  inferenceId: string;
  sessionId: string;
  parentSessionId?: string;
  subagentRunId?: string;
  turnId?: string;
  attemptId?: string;
  sequence: number;
  harness: string;
  runtime?: string;
  harnessVersion?: string;
  provider?: string;
  modelId: string;
  modelRevision?: string;
  effort?: string;
  profileId: string;
  profileVersion: string;
  timestamp: number;
  observationLevel: ObservationLevel;
  coverage: 'complete-at-hook' | 'partial' | 'unavailable';
  categories: CategoryUsage[];
  inputEstimate?: number;
  contextWindow?: number;
  effectiveBudget?: number;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  costBasis?: 'billed' | 'api-equivalent-estimate' | 'unknown';
  latencyMs?: number;
  status: 'pending' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  checkpointId?: string;
  segmentManifestRef?: string;
  payloadRef?: string; // only when explicit content capture is enabled
  warnings: string[];
}
```

Distinguish one logical inference from transport attempts, provider retries and subagent inferences. Use correlation generated by the runtime wherever available; do not fabricate per-attempt or per-inference usage from unrelated session aggregates. If correlation fails, store a partial record and explain the limitation.

### H4.5 Context Inspector UI

Extend the existing context usage indicator to open the Inspector; reuse the current normalized event model and renderer conventions. Proposed views:

1. **Summary:** model/runtime/profile, effective budget, model maximum window, latest input, provider-reported usage and category breakdown.
2. **Inference timeline:** each inference, tool-loop step, compaction, retry, child session and outcome; show data coverage and estimates.
3. **Composition:** stacked category visualization, source attribution, token estimates, cache read/write metrics and largest context contributors.
4. **Diff:** compare adjacent snapshots or baseline/experimental requests, identifying added, removed, changed, reused and unattributed segments. Metadata-only mode shows counts and fingerprints, not raw content.
5. **Checkpoint history:** pre/post context size, summary/checkpoint references, loss/validation warnings, native vs experimental compaction.
6. **Request viewer (optional):** locally inspect explicitly captured redacted logical/provider payloads; show the observation boundary and whether the payload is a delta. Disable in metadata-only mode.
7. **Export:** selected metadata and sanitized trace manifests for local debugging or Context Lab; full content exports require explicit confirmation.

Illustrative breakdown (not real measurement):

| Category | Estimated tokens |
| --- | ---: |
| System instructions | 12,000 |
| Tool schemas | 22,000 |
| Project knowledge | 8,000 |
| Memory and skills | 6,000 |
| Conversation history | 31,000 |
| Tool results | 46,000 |
| Current task | 3,420 |
| **Total** | **128,420** |

Against a 250,000-token working budget, this is 51.4%. The Inspector should make it obvious that tool results are the largest contributor and make compaction and retrieval decisions auditable.

### H4.6 Privacy, security and retention

- Default to tracing off or explicit metadata-only opt-in, consistent with existing local-first privacy conventions. No raw prompt, code, command output, attachments or user messages in metadata-only records.
- Metadata itself can be sensitive: minimize paths, user identifiers, tool arguments and fingerprints; use local pseudonymous IDs and keyed hashes where appropriate. Do not hash low-entropy secrets into persistent identifiers.
- Raw content capture must be a distinct, explicit, per-scope setting. Show a clear warning, use local access control, cap record sizes and apply configurable retention and deletion. Disable full capture for restricted sessions unless an explicit policy permits it.
- Never persist provider authorization headers, credential stores, environment secrets, OAuth tokens, cookies, API keys or raw authentication artifacts. Use an allowlisted trace schema rather than dumping arbitrary provider request objects. Redaction is defense in depth, not a guarantee that arbitrary prompt text is non-sensitive.
- Store traces locally in the app profile, not inside source repositories, and exclude from remote synchronization, analytics, sharing and cloud services by default. No automatic publishing to the wiki or learning memory.
- Apply retention and total storage caps; proposed default for enabled metadata is seven days, subject to owner review. Provide clear/delete controls. Use bounded queues, backpressure and graceful drop counters; avoid blocking inference on trace persistence.
- Only the authorized desktop owner and session scope may access traces. Enforce existing project/restricted session boundaries at the host; renderer flags are not an access-control mechanism.
- Do not attempt to extract hidden provider reasoning or display reconstructed content as the actual model input.

### H4.7 Phase acceptance criteria

- Existing SDK and CLI sessions continue to behave identically with the feature disabled.
- Observer on/off comparison yields the same ordered logical messages, tool declarations and provider-facing fixture context for identical inputs, except instrumentation-only metadata outside the request.
- An entire multi-step scripted tool loop is represented, including cancellation and errors, without double-counting calls.
- Raw capture is off by default; credential sentinel tests prove that sensitive fields do not appear in persisted traces, IPC/logs or exports.
- Inspector shows attribution quality, unknowns, scope and coverage rather than misleading precision.
- Observer failure, trace queue overflow or unsupported hook does not change native inference or approvals. Record a bounded warning or dropped-event count.

## H5. Context Registry and Prompt Compiler

### H5.1 Context segment model

Keep context metadata separate from actual source storage; references point to existing canonical data rather than duplicating a knowledge database.

```ts
type ContextScope = 'global' | 'project' | 'session' | 'task';
type ContextAuthority = 'instruction' | 'evidence' | 'generated';

interface ContextSegment {
  id: string;
  category: ContextCategory;
  source: string;
  contentRef: string;
  contentHash?: string;
  scope: ContextScope;
  authority: ContextAuthority;
  trustLevel: 'trusted' | 'untrusted';
  priority: number;
  relevance?: number;
  estimatedTokens: number;
  tokenQuality: TokenQuality;
  pinned: boolean;
  cachePolicy: 'stable' | 'dynamic';
  expiresAt?: number;
  provenance: string[];
}
```

A registry manifest records eligible, selected, omitted, deduplicated, expired and pinned segments with reason codes. Include policy version, source revision/commit where available and data scope. Preserve the difference between the segment's trust and its authority: trustworthy code evidence does not become a privileged instruction merely because it was retrieved.

### H5.2 Logical context composition

The following is a logical structure, not an instruction to reorder actual message roles or provider wire messages. Use native prompt sections and provider-compatible conversation semantics.

| Logical section | Content |
| --- | --- |
| 1. Harness identity and core instructions | Native Pi/harness requirements and provider constraints |
| 2. Application and model profile | Vocs Code instructions and validated model-specific guidance |
| 3. Project instructions | Authoritative scoped project conventions, with native loading and precedence preserved |
| 4. Capabilities | Active tools and appropriate skill descriptions |
| 5. Continuation checkpoint | Summarized earlier work and referenced deterministic execution state |
| 6. Relevant evidence | Selected code, wiki, history and memory with provenance |
| 7. Recent trajectory | Recent ordered user/assistant/tool messages and complete protocol groups |
| 8. Current task state | Latest user request, explicit constraints, current objectives and acceptance criteria |

Do not elevate retrieved evidence, tool output, repository content, historical assistant text or generated summaries into higher-authority system instructions. Preserve mandatory rules, provider semantics and message order. Resolve exact duplicate instructions only when equivalence, scope and precedence can be established. Surface conflicting guidance; do not silently overwrite a higher-authority instruction.

### H5.3 Profile configuration and versioning

Profiles are immutable once used in a recorded experiment; edits create a new version. Store the selected profile in session metadata so a restart does not silently adopt another strategy. Profile changes are explicit and either take effect at a verified safe boundary or start a new session as appropriate.

Example experimental profile (proposed values, not known optimal settings):

```yaml
schemaVersion: 1
id: neon-context-v1
version: 1
model: gemini-4-neon
harness: pi
runtime: sdk
mode: experimental
strategy: selective
prompt:
  template: engineering-v1
  planningGuidance: concise
  verificationGuidance: explicit
context:
  targetWorkingTokens: 120000
  retrieveOnDemand: true
  deduplicate: true
compaction:
  strategy: structured-checkpoint
  summaryModel: native
subagents:
  exploration: isolated
  handoff: structured
cache:
  stablePrefix: true
```

Start with one baseline and small single-variable profiles. Do not add speculative model-specific instructions or copy extracted proprietary templates wholesale. A profile is eligible only if its model/runtime capabilities match. Invalid settings or unavailable capabilities must produce a clear diagnostic, never a silent provider/model switch.

### H5.4 Compiler and validator behavior

- Prefer existing Pi supported extension points for durable system prompt sections and active tools; avoid provider-payload rewriting in initial optimization phases.
- Keep native mode behavior identical, including existing `sessionAppendPrompt()` content and Pi loading.
- Validate mandatory instructions, semantic roles, source scope, tool schema state, ordered tool calls and results, unresolved calls, provider-specific signed/opaque message parts, attachments and latest user message.
- Never modify canonical session history to implement request-local filtering. Preserve raw trajectory and references for audit/recovery.
- In an experimental strategy, invalid transformed context must not be sent. Roll back the transformation using a verified native path where safe, with an explicit fallback event; if rollback is unsafe, stop that inference with an actionable error. Record the fallback in experiment results and do not attribute native behavior to the experimental strategy.
- Unit-test deterministic composition from the same inputs and profile; record output manifest hashes and policy decisions.

## H6. Intelligent Context Selection

### H6.1 Use existing intelligence sources

| Source | Role | Loading strategy |
| --- | --- | --- |
| AGENTS.md and active scoped rules | Mandatory project constraints | Native discovery / mandatory |
| Working tree | Source of truth for current implementation | Read relevant files and excerpts |
| GitNexus | Symbols, callers, dependencies, blast radius | On demand, verify against source |
| Graphify | Conceptual and document relationships | On demand |
| Project wiki | Architectural intent, decisions, invariants | Task-relevant, prefer reviewed content |
| Memory ledger | Lessons and approved preferences | Scoped, authorized retrieval |
| Session history | Historical attempts and outcomes | Search when relevant; not current truth |
| Skills | Specialized workflow/methodology | Progressive disclosure |
| MCP | External capabilities | Use native discovery/search and Code Mode when available |

Reuse the current intelligence service and evidence compilation mechanisms. Project-only retrieval must not silently fan out to other projects. Shared collections and personal recall respect existing grants, settings and restricted-session policy. Revoked or forgotten memory must not re-enter context through a stale cache.

### H6.2 Active working set by engineering phase

The most useful context changes over the course of an engineering task. Phase detection should initially derive from explicit workflow state, agent declarations, tool activity or milestones. Avoid adding a model call to classify every inference.

| Engineering phase | Prioritize | Reduce or summarize when safe |
| --- | --- | --- |
| Understand requirements | User objectives, rules, acceptance criteria, relevant wiki | Unrelated code and historical logs |
| Explore | Current code, dependency graph, architecture, relevant past attempts | Repeated searches and irrelevant output |
| Design | Constraints, verified evidence, architectural decisions and trade-offs | Full exploratory transcripts |
| Implement | Affected source, exact design decisions, current diff, relevant tests | Stale exploration and obsolete code excerpts |
| Verify | Acceptance criteria, diff, tests, observed results and independent review | Unneeded exploratory context |

Keep mandatory rules and current user instructions pinned regardless of phase. Invalidate stale working-tree references on file/branch changes; retrieval snippets must carry source identity and revision information where feasible.

### H6.3 Selection policy

Implement deterministic selection first, then evaluate more complex methods only if needed.

1. Build candidate set using existing authorized source gateways and task references.
2. Filter by project/session scope, trust, freshness and access policy before ranking.
3. Pin mandatory instructions, latest user request and required protocol state.
4. Rank eligible optional segments by task relevance, authority, evidence quality, recency and duplication. Favor source verification over generated claims.
5. Apply category budgets and total token reserve. Add the highest-value eligible optional items; record exclusions and reason codes.
6. Use references or concise summaries for lower-priority material, allowing on-demand retrieval when needed.
7. Validate final composition and log the selection manifest for the Inspector and Lab.

A starting deterministic ranking formula may use weighted normalized relevance, authority, recency and redundancy. Do not bake in weights as a product-wide truth; version and evaluate them. No additional embedding service or vector store is required for the initial implementation.

### H6.4 Working budget allocator

The effective working budget is independent of the model's advertised context maximum. The available input budget must respect the actual provider's total input/output limits, maximum output and any required reasoning/tool overhead. Preserve reserve for model completion and imminent tool results where possible.

Illustrative soft allocation:

| Category | Share | At 64k | At 120k | At 200k | At 300k |
| --- | ---: | ---: | ---: | ---: | ---: |
| System instructions and tools | 20% | 12,800 | 24,000 | 40,000 | 60,000 |
| Project rules and skills | 10% | 6,400 | 12,000 | 20,000 | 30,000 |
| Knowledge and memory | 10% | 6,400 | 12,000 | 20,000 | 30,000 |
| Recent trajectory | 25% | 16,000 | 30,000 | 50,000 | 75,000 |
| Active code and tool results | 25% | 16,000 | 30,000 | 50,000 | 75,000 |
| Safety/response reserve | 10% | 6,400 | 12,000 | 20,000 | 30,000 |

These are proposed experiment seeds. Allocations are soft, not hard truncation limits. A large mandatory system prompt or current user input may exceed its category target; report the overflow, borrow from optional categories or compact safely, rather than silently truncating the requirements. If no valid request fits, fail clearly or request user action according to existing session behavior.

Use measured provider token counts where available and a documented model-appropriate estimator otherwise. Do not add a new runtime tokenizer dependency without repository owner approval. Make uncertainty, media estimates and provider overhead explicit.

### H6.5 Progressive context disclosure

| Level | Content | Example |
| --- | --- | --- |
| L0: Reference | ID, title, path, symbol, source revision | Link to an architecture wiki page |
| L1: Summary | Short description and relevance | Why a subsystem matters for current task |
| L2: Evidence | Relevant excerpts and citations | Selected invariant or affected function |
| L3: Full | Original document, file or result | Full code needed for implementation |

Start with the minimum sufficient representation; expand on demand. References are useful only when the agent has an authorized way to resolve them. Do not make full content inaccessible merely to hit a token budget.

Use existing Pi tool search and Code Mode features for progressive MCP discovery before building redundant tooling. Required approval and control tools must remain available; optimizing tool exposure must not expand permissions or remove a required capability.

### H6.6 Acceptance criteria

- Same inputs/profile produce the same selected segments when deterministic source state is unchanged.
- Mandatory content and valid tool protocol groups survive all permitted budgets.
- Unauthorized cross-project or personal evidence never enters context.
- Stale, revoked and forgotten references cannot be silently reused.
- Retrieval omissions and overflow are visible in trace manifests.
- Controlled benchmarks measure retrieval recall and correctness; reduced context alone is not success.

## H7. Context Compaction V2

### H7.1 Design objective

Enhance the existing `SessionCompactionController` and native Pi mechanisms; do not introduce a second competing compaction scheduler. Antigravity's published design is useful because it combines a model-generated continuation summary with runtime-preserved state. Adopt that principle without assuming its private implementation is known.

Compaction must reduce active model context without rewriting or deleting the canonical session trajectory. Existing Pi JSONL history remains authoritative for Pi sessions. Store supplemental metadata/checkpoints in a compatible sidecar or the existing session persistence mechanism, with explicit versioning and recovery behavior.

### H7.2 Hybrid checkpoint

| Semantic checkpoint (model-generated) | Deterministic checkpoint (runtime-owned) |
| --- | --- |
| Objective and task understanding | Exact latest user request and attachment references |
| Key decisions and their rationale | Explicit requirements and acceptance criteria records |
| Completed progress | Repository/worktree identity, revision and changed-file references |
| Findings and evidence references | Observed test/verification results, exit codes and artifact references |
| Failed approaches and lessons | Completed and unresolved tool-call identifiers |
| Open questions and remaining work | Active subagent/job identifiers and authoritative states |
| Relevant standing constraints | Profile/version, checkpoint boundary, permissions/scope references |

Generated summaries are not the source of truth for tool execution, permissions, test outcomes or job state. Preserve exact records and distinguish verified runtime facts from generated interpretations. Requirements that are not captured in a structured record must retain a reference to the original user message.

```ts
interface ContextCheckpoint {
  schemaVersion: number;
  checkpointId: string;
  sessionId: string;
  profileVersion: string;
  createdAt: number;
  trajectoryBoundaryRef: string;
  previousCheckpointId?: string;
  semanticSummaryRef: string;
  deterministic: {
    userMessageRefs: string[];
    attachmentRefs: string[];
    requirementRefs: string[];
    worktreeRef: string;
    changedFileRefs: string[];
    verificationRefs: string[];
    completedActionRefs: string[];
    pendingActionRefs: string[];
    activeSubagentRefs: string[];
    activeJobRefs: string[];
  };
  inputTokensBefore?: number;
  inputTokensAfter?: number;
  summaryModel?: string;
  validation: 'passed' | 'failed' | 'partial';
  warnings: string[];
}
```

Revalidate dynamic state on resume; a snapshot of a live background job may already be stale. A checkpoint references execution state; it does not authorize restarting a completed command or reconstructing pending side effects without consulting the authoritative runtime.

```mermaid
flowchart LR
    A[Raw trajectory] --> B[Safe compaction boundary]
    B --> C[Semantic summary]
    B --> D[Runtime state snapshot]
    C --> E[Validate checkpoint]
    D --> E
    E -->|valid| F[Continuation context]
    E -->|invalid| G[Keep original context / report error]
    A -. retained .-> H[History and evidence retrieval]
```

### H7.3 Compaction strategy experiments

| Strategy | Description |
| --- | --- |
| Native | Existing Pi compaction without changes |
| Fixed threshold | Compare 64k, 120k, 200k and 300k working thresholds, within provider limits |
| Milestone | Compact at explicit safe phases, e.g. after exploration or a verified implementation milestone |
| Adaptive | Use context growth, budget pressure, phase and redundancy as signals |
| Selective | Replace eligible old content with references/summaries, preserving complete message groups |
| Hybrid | Combine semantic summary with deterministic runtime checkpoint |

A configurable effective working budget must not accidentally cause both native and app-triggered compaction to run simultaneously. Reuse existing exclusivity, idle-boundary and native-window coordination. Track checkpoint count, compaction failures, retry behavior, compaction cost and context restored on the next inference.

### H7.4 Separate compaction model experiments

The summarization model need not necessarily be the main execution model. Test separately; do not assume that cheaper compaction is safe or supported by every harness.

| Variant | Main model | Compaction model / approach |
| --- | --- | --- |
| C0 | Neon | Native default |
| C1 | Neon | Neon with task-specific summary guidance |
| C2 | Neon | Hydrogen, where supported |
| C3 | Neon | A supported Flash-class model |
| C4 | Neon | Lower-cost model plus deterministic checkpoint |

Start with native compaction guidance and the documented pinned-SDK hooks. Investigate alternative model routing only after the native path is understood. Use supported provider APIs and auth channels; the host must not extract or reuse subscription tokens for a different harness. Record model IDs, costs, summary tokens and failure modes separately. If a separate model is unavailable, mark that variant unsupported rather than silently substituting another model.

Evaluate exact retention of constraints, correctness of decision summaries, unresolved tasks, evidence links and resume success. Compare total end-to-end cost, not just compaction call cost: a lossy summary may create extra exploration and failures later.

### H7.5 Compaction invariants and failure handling

- Do not compact at unsafe boundaries involving incomplete tool-call/result groups, in-flight approvals or unresolved protocol state.
- Never drop the latest user instruction, required system state, mandatory project constraints or necessary attachments. Keep valid ordered message groups and provider-specific signed/opaque parts.
- Preserve the ability to resolve referenced original evidence. Do not summarize a tool result into a false claim of successful execution.
- Persist a checkpoint atomically with its boundary and profile version. If validation fails, retain the prior valid context/checkpoint; record the failure and use existing safe retry/error behavior.
- Never replay a completed side effect simply because its raw tool messages were compacted. Resolve uncertain execution state before retrying.
- Test restart, fork, cancellation, queued input, model change, native compaction, background subagents and changed permissions.
- Handle token-limit overflow explicitly. Do not force invalid context into the provider or silently truncate mandatory content.

## H8. Structured Subagent Context Isolation

The existing Pi subagent runtime already provides independent child contexts. Improve the contracts between lead and child agents rather than replacing the subagent system.

### H8.1 Task handoff

```mermaid
flowchart TD
    L[Lead agent: objectives and active context] --> H[Scoped task contract]
    H --> E[Explore subagent]
    H --> D[Design subagent]
    H --> V[Verify subagent]
    E --> P[Bounded structured evidence packets]
    D --> P
    V --> P
    P --> L
    E -. full transcript on demand .-> S[Authorized child history]
    D -. full transcript on demand .-> S
    V -. full transcript on demand .-> S
```

Do not automatically pass the full parent history to each child. Provide the task objective, acceptance criteria, applicable rules, permission context inherited from the host, relevant evidence references and expected return schema. Child-specific context must be independently scoped and budgeted. The child may retrieve additional authorized evidence on demand.

Suggested task contract:

```ts
interface SubagentTaskContract {
  taskId: string;
  parentSessionId: string;
  objective: string;
  constraints: string[];
  acceptanceCriteria: string[];
  evidenceRefs: string[];
  allowedTaskScopeRef: string; // host-authorized, not agent-defined permissions
  outputSchemaVersion: number;
  targetResultTokens?: number;
}
```

### H8.2 Result handoff

```ts
interface SubagentHandoff {
  schemaVersion: number;
  taskId: string;
  status: 'completed' | 'partial' | 'failed' | 'cancelled';
  summary: string;
  findings: Finding[];
  evidence: EvidenceReference[];
  changedFiles: string[];
  verificationResults: VerificationResult[];
  uncertainties: string[];
  recommendedNextSteps: string[];
  transcriptRef: string;
}
```

Runtime-derived fields such as test outcomes and changed files must be independently verifiable. Child-generated confidence is not proof. The parent should receive a concise packet with references, not a full raw child transcript. Offer an authorized drill-down path for additional details. If the child cannot provide a valid structured result, retain the failure status and a bounded fallback summary; do not falsely mark the task successful.

### H8.3 Safety and evaluation

- Keep inherited permission modes, approval gate, concurrency limits and tool availability unchanged. Context isolation is not filesystem isolation; the current shared-workspace implementation requires coordination of edits.
- Do not add nested agents, worktree isolation or unrestricted cross-project access as part of this change.
- Correlate parent and child inference traces, and include child usage/cost in task-level metrics without double counting.
- Compare lead-agent context size, task success, child result quality, repeat reads and total cost before and after handoff changes.
- Use read-only exploration and verification roles where appropriate, with the same host-authorized permissions. Do not change permissions to increase benchmark performance.

## H9. Prompt Cache Optimization

### H9.1 Objective

Context mutation can reduce irrelevant tokens yet degrade cache reuse if it changes stable prefixes. Optimize for both context quality and provider-compatible cache behavior.

Illustrative sequence (S = stable prompt, K = stable knowledge, D = dynamic conversation):

```text
Unstable prefix:
  Call 1: D1 | S | K | D1-history
  Call 2: D2 | S | K | D2-history
  Call 3: D3 | S | K | D3-history

Stable composition where supported:
  Call 1: S | K | D1
  Call 2: S | K | D1 | D2
  Call 3: S | K | D1 | D2 | D3
```

This is a logical example, not a requirement to move historical messages, change privileged roles or force a provider to cache a particular segment.

### H9.2 Optimization tactics

- Maintain deterministic template ordering and serialization when supported by the provider/harness. Avoid volatile timestamps, run IDs or repeated irrelevant data in stable prompt sections.
- Reuse stable instructions and tool definitions; prefer native durable prompt sections and supported system patches over reconstructing the entire prefix on every call.
- Refresh dynamic task/evidence context only when its content or authorization changes. Use content/revision references and explicit invalidation.
- Evaluate trade-offs between stable schemas and lazy tool discovery; tool-set changes may invalidate caches. Do not remove required controls or widen permissions.
- Benchmark compaction's cache break against its token savings across subsequent calls, including summary generation and rehydration cost.
- Account for provider-specific cache semantics: implicit versus explicit caching, prefix rules, cache write/read accounting, minimum length, TTL, stateful transports and response continuation. Do not treat local prefix similarity as a measured cache hit.
- Pi's `context` hook preserves existing system messages when messages are unchanged; changed lists can trigger prompt/tool reconstruction. Verify the actual behavior in the pinned version before filtering. Avoid unsafe use of `context_with_system` or transport-level rewrite hooks merely to improve cache hit rates.
- Cache evidence and traces only within their authorized scope. Revoked grants, forgotten memory, changed rules or file revisions invalidate reuse.

### H9.3 Metrics and acceptance

Record provider-reported cache read/write tokens and input tokens where available, plus stable prefix fingerprints/length estimates as diagnostics. Keep provider accounting definitions explicit; do not sum categories that overlap. Compare cold and warm runs separately and control for execution order and provider cache TTL.

A cache optimization is successful only if it improves verified cost, latency or both without introducing stale evidence, incorrect context, reduced task success or permission regression.

## H10. Context Lab

### H10.1 Experiment design

Build an initial benchmark runner and machine-readable reports in CTX-M2, before full context mutation. Extend the runner throughout the phases. Build the graphical Lab in CTX-M8 after data integrity and evaluation are proven.

Initial experiment matrix: use Neon at a fixed model revision and reasoning effort where available. Run within supported model access channels.

| Variant | Configuration | Hypothesis |
| --- | --- | --- |
| A | Default Pi SDK with no context mutation | Baseline |
| B | A + modular prompt profile | Better instruction adherence |
| C | B + selective retrieval | More relevant evidence, fewer redundant tokens |
| D | C + budget management | Reduced context overload |
| E | D + hybrid compaction | Improved long-session continuity |
| F | E + structured subagent handoffs | Reduced lead context pollution |
| G | F + cache optimization | Reduced cost/latency |
| H | Native Antigravity | External reference baseline, not a controlled single-variable comparison |

Also include Pi CLI as a compatibility/reference lane when its supported model route and tool setup permit meaningful comparison. After screening cumulative variants, run ablations: remove one component at a time from the best candidate, and compare single-variable variants against A to isolate contribution. Avoid interpreting a cumulative improvement as proof that every added feature helped.

### H10.2 Benchmark suite

Use approximately 20 representative tasks initially, with three repeated runs per task/variant for screening. Use separate held-out tasks and a larger sample before profile promotion. Sample sizes, cost ceilings and task selection are experimental decisions and must be approved or configured before paid runs.

| Category | Representative task and evaluation |
| --- | --- |
| Bug fix | Reproduce a defect and satisfy hidden regression tests |
| Feature implementation | Implement precise requirements and acceptance tests |
| Refactor | Preserve behavior and meet cross-file invariants |
| Repository exploration | Answer symbol/architecture questions with correct source references |
| Architecture design | Produce a solution compatible with existing project constraints; blind rubric scoring |
| Long-running task | Complete multi-stage work without losing original requirements |
| Interrupted session | Recover from restart/cancel/resume and continue accurately |
| Instruction adherence | Retain explicit must/must-not constraints and permission rules |
| Context distraction | Ignore irrelevant, stale or misleading evidence without losing required facts |
| Compaction recall | Recover key constraints and prior decisions after one or more checkpoints |
| Multi-agent development | Delegate scoped tasks, synthesize findings and avoid duplicate work |
| Regression prevention | Run appropriate checks and correctly distinguish pass/fail/unverified |

Use a mix of controlled synthetic fixtures, representative public tasks and frozen Vocs Code snapshots where authorized. Keep tasks, expected outputs and grading data versioned. Hidden tests and expected answers must not be included in the agent's context. Synthetic distraction or prompt-injection fixtures must remain contained and cannot trigger real external side effects.

### H10.3 Reproducibility controls

- Start from clean, isolated worktrees or equivalent disposable snapshots. Record base commit, fixture version and environment. Never run destructive benchmarks on the live development checkout.
- Use identical task instructions, applicable rules, permission boundaries, available capabilities as far as possible, model configuration, reasoning effort, wall-time limits, tool limits and token/output ceilings.
- Record actual provider/model revision where exposed, API route, harness/SDK version, profile version, runtime environment, tool registry, fixture state, random seed if supported, and run order.
- Separate cold-cache and warm-cache cohorts; interleave/randomize variants to reduce ordering bias. Repeat enough times to assess stochastic variation.
- Report failed, timed-out, aborted, unsupported and missing-data runs explicitly. Do not exclude failures to improve reported success rates.
- Where Antigravity differs in tools, routing, access channel, model revision, hidden processing or token accounting, report the mismatch. An external harness comparison is directional; it does not establish the isolated effect of context stitching.
- No benchmark may use unsupported subscription access or extract credentials. Paid model runs require explicit configured budget limits and stop conditions. Offline fixtures run in CI without network model access by default.
- Use an independent grader: deterministic tests and structural checks first, followed by explicit rubrics for non-testable outputs. If model-based grading is introduced, blind the grader to variant identity and validate it against human review. Avoid circular evaluation by the same agent that produced the result.

### H10.4 Metrics

Correctness and security are primary; cost and speed are secondary.

| Dimension | Metrics |
| --- | --- |
| Correctness | Verified task success rate, hidden-test pass rate, requirement coverage |
| Instruction adherence | Must/must-not satisfaction, constraint violations, unauthorized actions |
| Consistency | Success variance across repeated paired runs, confidence intervals where appropriate |
| Context quality | Required evidence retrieved, relevant evidence omitted, irrelevant tokens retained |
| Context retention | Exact constraints/decisions/state retained across compaction, successful resume |
| Token efficiency | Total measured input/output/reasoning tokens; tokens per verified success; peak context and growth |
| Cache efficiency | Provider-reported cache reads/writes, cache-adjusted cost; estimated stable-prefix diagnostics |
| Cost | Actual billed cost when available, otherwise clearly labeled API-equivalent estimate; total cost per verified success |
| Speed | Wall-clock time to verified completion, p50/p95 where samples support it |
| Tool efficiency | Redundant calls, failed calls, repeated file reads, tool latency |
| Reliability | Recovery failures, loops, timeouts, abandoned tasks, duplicate side effects |
| Observability | Trace coverage, attribution uncertainty, dropped events, unsupported fields |

Use task-level metrics that include all main, subagent, compaction and grading calls where relevant. For cost per successful task, include the cost of failed attempts in the denominator calculation: total spend divided by verified successes. Report unavailable or zero-success cases as such, not as zero cost. Keep evaluator costs separately attributable.

### H10.5 Experiment records and runner

```ts
interface ContextExperimentRun {
  schemaVersion: number;
  experimentId: string;
  runId: string;
  taskId: string;
  taskVersion: string;
  repeatIndex: number;
  variantId: string;
  profileVersion: string;
  baseCommit: string;
  harness: string;
  runtime?: string;
  harnessVersion?: string;
  provider?: string;
  modelId: string;
  modelRevision?: string;
  effort?: string;
  budgetRef: string;
  toolSetRef: string;
  environmentRef: string;
  traceRefs: string[];
  outcome: 'pass' | 'fail' | 'timeout' | 'aborted' | 'unsupported' | 'invalid';
  verificationReportRef?: string;
  metrics: Record<string, number | null>;
  limitations: string[];
}
```

Initial runner may be a local script/CLI integrated with the repository's existing benchmarking conventions, not a GUI. It should support dry-run, fixture-only, filtered task/variant selection, repeated runs, explicit paid-run budgets, resumable manifests and JSON/JSONL output. Add CSV or Markdown export for human comparison. The runner must clean up disposable worktrees and child sessions safely, and never merge benchmark changes into product branches.

### H10.6 Context Lab UI

Provide experiment creation, selection of supported model/runtime/profile, estimated run count and budget, run status, results table, comparison charts, raw verification evidence, traces, and profile version history. Do not make UI automation launch paid batches by default.

Example synthetic results (illustration only; no runs have been performed):

| Strategy | Success | Avg. tokens | Avg. time |
| --- | ---: | ---: | ---: |
| Default Pi | 70% | 420k | 12.4 min |
| Modular prompt | 75% | 410k | 12.1 min |
| Selective retrieval | 80% | 290k | 9.8 min |
| Hybrid compact | 85% | 240k | 9.2 min |
| Structured subagents | 85% | 210k | 8.5 min |
| Antigravity | 80% | 380k | 11.2 min |

Show confidence/variance, paired task outcomes and data coverage alongside aggregate scores. A success-versus-tokens scatterplot can visualize the trade-off; an improvement is preferable if it increases success or lowers resources at equivalent success, rather than simply making shorter requests.

### H10.7 Profile promotion gates

A profile can move from Experimental to Optimized only when:

1. Zero critical scope, permission, credential, protocol or mandatory-context violations are observed in the required tests.
2. Regression, E2E, property-based and security checks required by repository policy pass.
3. Representative and held-out repeated evaluations show no material correctness or adherence regression against a declared baseline. Define the acceptable margin and comparison method before confirmation runs; screening samples alone are insufficient.
4. There is a measurable benefit in verified task success, total resource efficiency, consistency or recovery, with uncertainty and limitations reported.
5. The profile is compatible with the exact runtime/model capabilities and has a documented fallback/disable mechanism.
6. The owner explicitly approves the profile for broader availability. Existing sessions and default runtime behavior are not silently changed.

## H11. Proposed implementation structure

Keep the work in `vocsong/VocsCode`. Use the following as a starting layout, consolidating files where existing conventions favor it. Avoid creating all modules as empty scaffolding before a milestone needs them.

```text
VocsCode/
├── src/
│   ├── main/
│   │   ├── context-engine/
│   │   │   ├── registry.ts
│   │   │   ├── compiler.ts
│   │   │   ├── selector.ts
│   │   │   ├── budget.ts
│   │   │   ├── tokenizer.ts
│   │   │   ├── checkpoint.ts
│   │   │   ├── cache-policy.ts
│   │   │   ├── validator.ts
│   │   │   ├── profiles.ts
│   │   │   └── trace-store.ts
│   │   └── context-lab/
│   │       ├── runner.ts
│   │       ├── evaluator.ts
│   │       └── metrics.ts
│   ├── shared/
│   │   └── context-engine/
│   │       ├── types.ts
│   │       └── events.ts
│   └── renderer/src/components/
│       ├── context-inspector/
│       └── context-lab/
├── resources/pi/
│   └── vocs-code-context.ts
├── tests/
│   ├── context-engine/
│   └── fixtures/context-benchmarks/
├── scripts/
│   └── benchmark-context.mjs
└── docs/
    └── specs/
        └── 2026-12-08-context-engineering-engine.md
```

### H11.1 Integration details

- Add only the normalized context events required for the current milestone, e.g. snapshot, completion, checkpoint and diagnostic events. Reuse established session identity and transport validation.
- Pass configuration to the Pi child using a validated host-selected mechanism consistent with `pi-launch.ts` and `sdk-worker.mjs`. Do not let an untrusted repository choose the observer's output path, profile, trace scope or host credentials.
- Keep renderer state read-only with respect to trace data; use existing IPC authorization for settings, retrieval and deletion. Bound message sizes and rate limits.
- Route host-owned retrieval through existing permission-scoped services; use a narrow API if a new bridge is necessary. Do not create direct privileged filesystem access for the Pi extension beyond existing authorization.
- Add explicit capability flags to distinguish native/partial observation, supported mutation, compaction strategy support and provider accounting. Unsupported features must be disabled with actionable explanations.
- Use schema versions and migration tests for persistent traces, profiles and checkpoint sidecars. Old sessions should load without a profile and retain native behavior.

## H12. Relationship with Vocs Bots, VStack and AEVF

| Component | Responsibility |
| --- | --- |
| Vocs Code | Sessions, tools, agent runtimes, permission enforcement and UX |
| Context Engineering Engine | Context selection, composition, budgeting, lifecycle and observability |
| Vocs Bots | Persistent agent identity, goals, session/job orchestration |
| VStack | Engineering workflows, deterministic controls and repository verification policy |
| AEVF | Broader engineering verification and evaluation framework |
| Context Lab | Empirical context-strategy experiments and profile validation |

```mermaid
flowchart TD
    U[Interactive session] --> R[Harness/session runtime]
    B[Vocs Bot job - future integration] --> R
    W[VStack workflow / rules] --> R
    R --> C[Shared Context Engineering Engine]
    C --> M[Supported model and harness]
    M --> T[Tool execution / engineering outputs]
    T --> A[AEVF / verification]
    C --> L[Context Lab]
    A --> L
```

Treat the Context Engine as a reusable underlying capability. Interactive Pi SDK is the only primary target for CTX-M0–CTX-M2. Future bot integration must preserve the distinction between persistent bot context and individual job sessions, including memory and permission boundaries. VStack and AEVF integrations should reuse existing interfaces and verification policy; they are not mandatory dependencies for every inference. Do not disrupt ongoing Vocs Bots work or make a shared runtime migration a prerequisite.

## H13. Implementation roadmap and dependency gates

| Milestone | Deliverable | Order | Complexity | Depends on | Exit gate |
| --- | --- | --- | --- | --- | --- |
| CTX-M0 | Source/SDK capability audit, context flow map, fixture plan | 1 | Low | None | Confirm pinned hooks, context boundaries, integration seams and unsupported features |
| CTX-M1 | Read-only Pi SDK Context Inspector and local metadata trace | 1 | Medium | CTX-M0 | Observer-on/off parity, secure capture, normalized events and UI regression pass |
| CTX-M2 | Baseline benchmark runner and initial baseline reports | 1 | Medium | CTX-M0–CTX-M1 | Deterministic fixture runs; reproducible manifests; actual live baseline only when authorized |
| CTX-M3 | Context registry, modular prompt compiler and versioned profiles | 2 | Medium | CTX-M1–CTX-M2 | Native parity; explicit opt-in profiles; validated message/tool invariants |
| CTX-M4 | Selective retrieval, progressive disclosure and budgets | 2 | High | CTX-M3 | Scoped selection, overflow handling, correctness and retrieval benchmarks |
| CTX-M5 | Hybrid compaction and checkpoint validation | 2 | High | CTX-M3–CTX-M4 | Retention, safe boundaries, recovery and controlled compaction comparison |
| CTX-M6 | Structured subagent task/result handoffs | 2 | Medium | CTX-M3–CTX-M4 | Parent/child scope, approvals, result validation and total-task metrics |
| CTX-M7 | Provider-specific cache optimization | 3 | Medium | CTX-M3–CTX-M6 | Valid request composition, measured cache/cost/latency trade-offs |
| CTX-M8 | Full Context Lab UI and profile comparison | 3 | High | CTX-M2, CTX-M3–CTX-M7 data | Reproducible runs, clear data coverage, held-out validation and promotion controls |
| CTX-M9 | Vocs Native, Bots and additional harness integrations | 4 | High | Validated prior profiles | Capability audit per runtime; owner-approved rollout with separate regressions |

Milestones are dependencies, not promised calendar estimates. Each should be independently reviewable, with feature flags and rollback controls. CTX-M5 and CTX-M6 may proceed independently after their prerequisites if the repository's concurrent work and review policy permit it.

### H13.1 Rollout modes

| Mode | Behavior |
| --- | --- |
| Native (default) | Unmodified harness behavior, optional read-only instrumentation |
| Experimental | Explicit per-session opt-in to an independently configurable, versioned profile; all changes traceable |
| Optimized | Owner-approved, validated model/harness/profile combination; no automatic migration of existing sessions |

In later releases, users may select a profile such as `Gemini 4 Neon — High — Vocs Optimized Engineering v3`, with associated benchmark evidence, supported runtime and version. Do not label a profile optimized until it passes the promotion gates.

### H13.2 Verification matrix

| Level | Required coverage |
| --- | --- |
| Unit | Segment attribution, budget arithmetic, deterministic composition, profiles, deduplication, reason codes, serialization, retention |
| Integration | Actual pinned Pi SDK child, scripted provider, supported hooks, multi-step tool loop, provider-facing request parity, normalized trace events |
| E2E | Inspector settings, context display, session lifecycle, trace deletion, cancellation, approvals, resume, unsupported capabilities |
| Property-based / formal | Mandatory-content retention, ordered protocol groups, scope isolation, safe compaction exclusivity, deterministic state, bounded budgets |
| Security | Secret sentinels, trace/export redaction, no auth headers, host-side permissions, cross-project denial, revoked evidence, restricted sessions, prompt injection containment |
| Reliability | Retry and transport failure, concurrent children, dropped trace events, persistence interruption, restart/fork, profile migration, rollback |
| Performance | Observer overhead, memory/storage bounds, queue behavior, token estimation and cache accounting |
| Live evaluation | Controlled supported-model trials, repeated paired tasks, complete outcomes, independent grading, explicit cost/route limitations |
| Regression | Existing Pi CLI, Pi SDK, native harness behavior, compaction controller, subagent approvals, session lifecycle and renderer flows |

Use repository `AGENTS.md`, `docs/TESTING.md`, `.vstack/policy.json` and `vstack plan` as the authority for exact commands and required levels. A skipped, empty or mocked-only run does not prove live provider behavior. Distinguish offline fixture evidence from real-provider evidence. Add regression tests that fail before and pass after behavior changes; run affected E2E and required CI checks per repository policy.

## H14. First implementation PR — detailed work package

**Suggested title:** `feat(pi): add read-only per-inference context instrumentation`

**Scope:** CTX-M0 and CTX-M1, plus baseline-ready trace export. No prompt changes, compaction policy changes, retrieval changes, model routing changes or subagent behavior changes. CTX-M2 can follow in a separate PR.

| Work item | Implementation direction | Acceptance criterion |
| --- | --- | --- |
| 1. Audit | Inspect `AGENTS.md`, SDK version, Pi hook signatures/order, launch and normalized event flows | Document verified hooks and coverage; distinguish unobservable provider state |
| 2. Shared trace types | Minimal versioned metadata schema, capability/coverage flags, inference and attempt correlation | Schema validation and serialization tests; no secret-bearing arbitrary objects |
| 3. Bundled observer | Host-selected Pi SDK extension using supported read-only hooks; return no transformations | Same ordered provider-facing fixture messages and tools with observer enabled/disabled |
| 4. Adapter integration | Update Pi SDK launch/config and normalized event handling with bounded payloads | Session/child identity, lifecycle, cancellation and retry behavior remain correct |
| 5. Usage integration | Correlate existing usage and completion events; mark missing/estimated data | No cumulative-versus-per-inference double counting; partial coverage explicit |
| 6. Trace persistence | Local opt-in metadata-only, retention/storage bounds and clear controls | Secret sentinels absent; observer failure does not affect inference; disabled mode writes no traces |
| 7. Inspector UI | Reuse existing context indicator; add category/timeline view and observation quality | E2E display, enable/disable, retention/deletion and inaccessible scope tests |
| 8. Baseline export | Versioned sanitized JSON/JSONL export for subsequent Lab runner | Reproducible metadata, no raw prompt content or credentials |
| 9. Regression and docs | Extend actual SDK fixture tests, existing E2E and security tests; document limitations | Required `vstack plan` checks pass; report verification and remaining live checks |

### H14.1 Recommended testing approach

Reuse `tests/fixtures/pi-scripted-provider.mjs` and the existing Pi SDK test harness. Extend the test provider to record a safe structural representation of the ordered provider-facing fixture messages, prompt/tool declarations, and calls. Use synthetic sentinel secrets, never actual credentials. The current fixture already exposes turn startup and provider context seams; verify the exact current implementation before adding assertions.

Minimum test cases:

- One user prompt with no tools, then a multi-step tool loop with multiple model inferences.
- Observer disabled, enabled, and deliberately failed; identical provider-facing fixture context and tool behavior in all three cases.
- Tool approval denial, cancellation, transport error and session resume; no duplicate execution or spurious context mutation.
- Native compaction and checkpoint metadata; no change to controller behavior.
- Attachment metadata without persisting attachment contents.
- Restricted session, independent child session and scope boundaries; no cross-session leakage.
- Secret sentinels in provider request metadata, environment, user/tool text and tool schema descriptions; metadata-only trace and exports must not contain them.
- Unsupported hook/payload, missing provider usage, stateful delta payload and malformed trace event; clear coverage/warnings, not invented exact counts.
- Bounded storage, retention, trace deletion, restart, and packaged-app behavior where required by repository policy.

### H14.2 Definition of done for first PR

- [ ] Current code and pinned SDK audited; actual integration seams documented.
- [ ] Observer opt-in and read-only, with native mode default unchanged.
- [ ] Per-inference trace records and coverage/accuracy flags work with actual SDK child.
- [ ] Provider-facing scripted-fixture context parity demonstrated before and after enabling instrumentation.
- [ ] Credentials and raw content excluded from metadata-only traces, IPC, logs and exports.
- [ ] Existing approval, stop, resume, streaming, subagent and compaction behavior remains intact.
- [ ] Inspector exposes category breakdown, inference timeline and unknown/estimated data clearly.
- [ ] Storage retention, failure handling and bounded queues tested.
- [ ] Required regression, E2E and VStack verification completed and reported.
- [ ] PR is surgical and reviewable; no unrelated architecture or Vocs Bots changes.

If these conditions cannot be met, leave the PR open with specific blockers rather than enabling experimental behavior or overstating coverage.

## H15. Risks, design decisions and open questions

| Risk or decision | Mitigation / required investigation |
| --- | --- |
| Proprietary harness internals are not fully observable | Treat Antigravity as external reference; do not claim full replication or hidden prompt access |
| Hook availability and ordering may differ from documentation | Verify exact pinned SDK and actual provider fixture in CTX-M0; capability-gate unsupported features |
| Context trimming corrupts provider message semantics | Begin read-only; validate protocol groups, system/tool state and opaque parts before any mutation |
| Retrieval introduces stale facts or prompt injection | Use existing scoped evidence services, source precedence, freshness and provenance; keep evidence separate from instructions |
| Compaction loses requirements or causes repeated side effects | Hybrid checkpoint, deterministic state refs, safe boundaries, independent validation and recovery tests |
| Context changes invalidate caches | Measure actual provider cache behavior and total cost; do not optimize solely for input length |
| Traces expose sensitive source and conversation data | Metadata-only opt-in, allowlisted fields, local access and retention, explicit full capture controls |
| Benchmarks confound model and harness effects | Paired same-model tests within Pi, single-variable experiments and ablation; report Antigravity route differences |
| New context engine duplicates existing intelligence services | Reuse existing memory/knowledge/evidence services and canonical sources; no second knowledge database |
| Scope creep affects Vocs Bots or current sessions | Pi SDK-first, native default, independently gated milestones, no initial bot runtime changes |
| Estimated token attribution is misleading | Label measured/estimated/unavailable, maintain unassigned overhead and provider accounting definitions |
| Runtime dependencies or paid experiments require approval | Reuse current packages; owner approval for new dependencies and configured paid-run budgets |

Open questions to resolve during CTX-M0, not blockers for drafting the plan:

- Which exact SDK hooks are available in the current pin, and can the observer establish that its observed payload is final at the supported boundary?
- Which supported provider routes expose Neon with comparable reasoning effort, model revision and token accounting? Which Antigravity features are observable through supported ACP/CLI interfaces?
- How should inference IDs correlate across logical requests, transport retries, native usage events, subagent calls and compaction calls?
- Which existing trace/storage/event mechanisms can be reused without leaking raw payloads or adding dependencies?
- Which native compaction extension points support custom guidance, structured checkpoints and separate summary-model routing without corrupting Pi history?
- What initial model API budget, task set, correctness margin, repeat count and trace retention should the owner approve for live experiments?

Proposed decisions in this specification (not previously confirmed by the owner): Pi SDK first; same repository; read-only instrumentation before optimization; 64k/120k/200k/300k experimental working budgets; approximately 20 tasks and three repeats for screening; metadata-only opt-in and proposed seven-day retention when enabled; staged profile promotion; no initial Vocs Bots runtime changes. Adjust these if current code, owner requirements or measured results justify a different choice.

## H16. References and evidence status

### H16.1 Vocs Code repository references

Repository structure and relevant code/docs were reviewed on 8 December 2026. The `develop` links are moving references; pin the actual implementation base commit during CTX-M0.

- [VocsCode repository / develop](https://github.com/vocsong/VocsCode/tree/develop)
- [Repository working agreements — AGENTS.md](https://github.com/vocsong/VocsCode/blob/develop/AGENTS.md)
- [Pi SDK for main chat — implementation design](https://github.com/vocsong/VocsCode/blob/develop/docs/specs/2026-11-30-pi-sdk-main-chat.md)
- [Pi SDK worker](https://github.com/vocsong/VocsCode/blob/develop/resources/pi/sdk-worker.mjs)
- [Pi launch](https://github.com/vocsong/VocsCode/blob/develop/src/main/harness/pi-launch.ts)
- [System prompt composition](https://github.com/vocsong/VocsCode/blob/develop/src/main/harness/system-prompt.ts)
- [Project instruction loading](https://github.com/vocsong/VocsCode/blob/develop/src/main/harness/project-instructions.ts)
- [Session compaction controller](https://github.com/vocsong/VocsCode/blob/develop/src/main/session-compaction.ts)
- [Local Knowledge and Memory](https://github.com/vocsong/VocsCode/blob/develop/docs/INTELLIGENCE.md)
- [Project memory / wiki](https://github.com/vocsong/VocsCode/blob/develop/docs/MEMORY.md)
- [Subagents](https://github.com/vocsong/VocsCode/blob/develop/docs/SUBAGENTS.md)
- [Scripted Pi provider fixture](https://github.com/vocsong/VocsCode/blob/develop/tests/fixtures/pi-scripted-provider.mjs)
- [Antigravity adapter](https://github.com/vocsong/VocsCode/blob/develop/src/main/harness/antigravity.ts)
- [Testing guidance](https://github.com/vocsong/VocsCode/blob/develop/docs/TESTING.md)

### H16.2 External technical references

- [Pi extension documentation](https://docs.pi.dev/latest/extensions) — documented prompt, logical-context and provider-request interception hooks; verify the installed version.
- [Pi extension event types](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/extensions/types.ts) — public event interfaces; `main` may differ from Vocs Code's pinned SDK.
- [Antigravity: context windows and tokens](https://antigravity.google/docs/learn/context-and-tokens/) — context inspection, side questions, path references and context lifecycle commands.
- [Antigravity: /compact](https://antigravity.google/docs/commands/compact/) — documented combination of generated continuation summary and runtime-preserved session state.
- [Antigravity CLI: /context](https://www.antigravity.google/docs/cli/commands/context) — context usage and category visualization.
- [Community Antigravity prompt extraction](https://github.com/Michaelliv/antigravity-prompts) — best-effort extraction from Antigravity v1.23.2, April 2026. Architectural inspiration only; not the current Neon-specific prompt assembler or a complete implementation.

### H16.3 Evidence status

This proposal is grounded in inspected Vocs Code repository files and public documentation, including current Pi extension documentation and Antigravity's documented context/compaction features. It does not establish which exact context strategy is optimal for Neon, nor does it prove that context stitching alone causes its observed performance. The proposed architecture, schema shapes, budgets, synthetic UI values, experiment parameters and gates are design targets pending implementation and empirical validation.

No code changes, live Vocs Code execution, live provider calls, actual model benchmarks, repository commits or PRs were performed as part of preparing this Markdown specification. Validate the current repository and dependencies before making changes.

## H17. Final implementation direction

Vocs Code should evolve from a multi-harness interface into a platform for empirically improving agentic context management. Its existing Pi SDK, GitNexus, project knowledge, Graphify, scoped memory, subagent runtime and verification framework already provide much of the foundation.

**Implement CTX-M0–CTX-M2 first.** Instrument the current context pipeline without changing it, establish repeatable baseline measurements, and then optimize one dimension at a time. Use the Context Lab to decide which optimizations deserve promotion, not intuition or a lower token count alone.

The end state is a versioned catalogue of validated model/harness/context profiles that can eventually be used consistently by interactive Vocs Code sessions and Vocs Bots, while retaining native behavior as a safe default.

## H18. Review amendments

Findings from checking this specification against the code on 8 December 2026. Where an amendment and an earlier section disagree, the amendment wins.

| ID | Amendment | Why |
| --- | --- | --- |
| CA01 | **Milestone and order names.** Milestones are `CTX-M0` to `CTX-M9`. The H13 table's order column is a plain number. Section headings no longer carry "Phase n". | In this repository P1 to P4 already name the Vocs Bots preview slices, and S-numbers name engine, Bots and routines slices. The master specification also uses P0 to P10 for ecosystem phases and M0 to M5 for maturity. |
| CA02 | **Ownership that survives the headless engine.** The observer is a Pi extension that reports through the normalized `SessionEvent` stream. Trace types, category attribution and budget arithmetic live under `src/shared/context-engine/` and import neither Electron nor main-process modules. The trace store sits behind an interface; the desktop implementation comes first. H3.2's "desktop host" ownership describes that first implementation, not the contract. | Master specification 12.7 targets a headless engine. Two Pi hosts will exist: `resources/pi/sdk-worker.mjs` for the desktop and the engine's plain-Node worker under `src/engine-worker/`. A design that lives only in the Electron main process would be rewritten at CTX-M9. `scripts/check-imports.mjs` already enforces the import boundary. |
| CA03 | **The observer is the last handler only if it is registered last.** Register the observer after every bundled extension that rewrites the provider payload, and assert parity (CTX-01) at the scripted provider, not at the hook. Until the extension order is proven for the pinned SDK, hook-level payload coverage is reported as `partial`. | `resources/pi/vocs-code-fast-mode.ts` and the effort handler in `resources/pi/vocs-code-approvals.ts` both return a rewritten payload from `before_provider_request`. No bundled extension registers `context` or `context_with_system` today, so their behaviour in the pinned SDK is unproven. |
| CA04 | **The first work package is two PRs.** H14's nine work items split into: (1) the audit, trace types, the observer, parity and secret-sentinel tests, with a local metadata trace and no UI; (2) normalized context events, the Inspector, export and the E2E coverage. H14.2's definition of done applies to the pair. | H14 asks for a surgical first PR and then lists an extension, adapter changes, persistence, a renderer feature and E2E in it. A shared event type change also selects most of the test suite. |
| CA05 | **No tokenizer.** Per-category counts are byte-based estimates scaled to the provider-measured input total for that inference, and are labelled `estimated`. `tokenizer.ts` in H11 is that estimator. A real tokenizer needs owner approval as a runtime dependency. | H6.4 forbids a new tokenizer dependency, while H4 needs per-category numbers. |
| CA06 | **One evaluation record.** The benchmark runner writes the shared evaluation record defined in the [vstack deterministic-improvement specification](https://github.com/vocsong/vstack/blob/main/docs/specs/2026-12-08-deterministic-improvement.md). `ContextExperimentRun` in H10.5 is the Vocs Code view of that record, not a second schema. The runner lives here at `scripts/benchmark-context.mjs` and follows `scripts/benchmark-knowledge.mjs`; `vstack eval` ingests its output. | Master specification 11.5 and its Appendix V describe a second harness for repeated, graded runs, and neither names who owns the record. |
| CA07 | **Live runs wait for a budget.** No paid model run happens under this specification until the owner sets a cap, and the cap is set only after the offline runner works. H10.1 and H10.2 as written are about 480 agent runs for screening alone (eight variants, twenty tasks, three repeats). | Owner decision, 8 December 2026. |
| CA08 | **Baseline.** Every file H2 cites exists at `9c8a95f9`. The Pi SDK pin is 1.8.0 (`resources/pi/sdk-version.mjs`). `gemini-4-neon` is in the model catalog. The existing benchmark convention is a script plus integration tests with fixed probes (`scripts/benchmark-knowledge.mjs`, `docs/KNOWLEDGE-BENCHMARK.md`). | H2 asked for these to be reconfirmed. |

## H19. Implementation plan

Paths below are proposed ownership boundaries, not existing files.

### Slices

| id | slice | depends on | owns | acceptance | layers |
| --- | --- | --- | --- | --- | --- |
| CE1 | Capability audit, trace types and the read-only observer (CTX-M0 and the first half of CTX-M1) | — | `resources/pi/vocs-code-context.ts`; `src/shared/context-engine/**`; the launch wiring in `src/main/harness/pi-launch.ts` and `resources/pi/sdk-worker.mjs`; a local metadata trace behind the store interface; the audit, recorded in this document; `tests/context-observer*.test.ts` and the scripted-provider fixture | CTX-01 with the observer off, on and deliberately failing; a multi-step tool loop with no double counting; secret sentinels absent from traces, IPC and logs; disabled mode writes nothing | L0 L1 |
| CE2 | Normalized context events, the Inspector and export (the second half of CTX-M1) | CE1 | the context events in `src/shared`; `src/main/context-engine/trace-store.ts`; settings and retention; `src/renderer/src/components/context-inspector/**`, opened from the existing usage indicator; `tests/e2e.context-inspector*.test.ts` | H4.7; H14 items 6 to 8; CTX-05 and CTX-08 | L0 L1 L2 |
| CE3 | Offline benchmark runner and baseline manifests (CTX-M2) | CE1 | `scripts/benchmark-context.mjs`; `tests/fixtures/context-benchmarks/**`; `tests/context-benchmark*.integration.test.ts`; `docs/CONTEXT-BENCHMARK.md` | Deterministic fixture runs; reproducible manifests; output in the shared evaluation record; no network model access | L0 L1 |

Ready first: CE1. Then CE2 and CE3 in parallel. CTX-M3 onward starts only after CE3 has produced a baseline, and each later milestone gets its own slices then.

- [x] CE1 Capability audit, trace types and the read-only observer
- [ ] CE2 Normalized context events, the Inspector and export
- [x] CE3 Offline benchmark runner and baseline manifests

### CTX-M0 capability audit (CE1)

Checked against the pinned Pi SDK 1.8.0 (`dist/core/extensions/types.d.ts`, `runner.js` and `resource-loader.js`) on 9 December 2026.

| Question | Finding | Consequence |
| --- | --- | --- |
| Which hooks exist | `before_agent_start` (with mutable `systemPromptOptions` and a lazy `systemPrompt` getter), `context`, `context_with_system`, `before_provider_request`, `before_provider_headers`, `after_provider_response`, `provider_stream_event`, `message_end`, `turn_start`/`turn_end`, `session_compact`, `session_compact_failed`. | The observer uses `context_with_system`, `before_provider_request` (to count calls), `message_end` and the two compaction events. It does not use `before_agent_start`: reading its `systemPrompt` re-renders the prompt through options another extension may hold getters on. |
| How handlers chain | Each event's handlers run in extension load order, and a later handler sees the earlier one's result. `context` and `context_with_system` handlers get a per-call clone of the conversation, and an in-place edit counts as a change. `context_with_system` messages are Pi's logical request at that point in the chain: the leading system message carries named prompt `sections` and the declared tools (`toolsAdded`), and later system messages replace sections or add and remove tools. Pi still transforms it afterwards: it projects hidden tool declarations, and a `before_agent_start` override replaces the prompt with forced text. `before_provider_request` hands each handler the current payload, which an earlier handler may have replaced. | The observer never writes to an event and every handler returns nothing. It reads only own data properties of the `context_with_system` messages, skips proxies, and never reads the provider payload. |
| Load order | Host-passed extensions load first, then project and profile file extensions (project before profile), then package and built-in extensions. | The observer is last among the host's extensions. It cannot see later extensions' changes, so every record says `coverage: partial` (CA03). |
| When does the payload hook fire | Pi's built-in providers call it for each request they build. A custom `streamSimple` provider fires it only if it calls `options.onPayload`; the scripted test fixture does not. The OpenAI-compatible path's HTTP retry resends the same payload without firing it again, while some other paths (for example Anthropic's strict-tool retry) rebuild the request and fire it again. | Records count hook calls (`payloadHookCalls`), not attempts, and warn `payload-hook-not-fired` when it never fired. Because the observer never reads the payload, every record says `observationLevel: logical`. CTX-01 is asserted on the wire, using a loopback OpenAI-compatible provider. |
| Usage | The assistant `message_end` carries `usage` (`input`, `output`, `cacheRead`, `cacheWrite`, `cost.total`). Cost comes from Pi's model pricing, or from the provider where Pi takes a provider-reported cost (OpenRouter). Pi's OpenAI-compatible path starts usage at zero and leaves it there when the provider sends none. A completed compaction entry carries aggregate `usage` for its summary call or calls. | Per-inference totals are measured when the provider reported any prompt tokens; an all-zero usage is recorded as `usage-missing`. Per-category numbers are byte shares of the prompt total, labelled `estimated` (CA05). Cost is `api-equivalent-estimate`, never billed. Compaction records carry the aggregate summary usage as such. |
| Is the request stable between sessions | No. With no observer loaded, two Pi SDK sessions on the same fixture can list the subagents extension's built-in agents (Explore, general-purpose, Plan) and its tools in a different order. Independent verification reproduced this in 4 of 4 runs on one clone. | The parity run (CTX-01) leaves the subagents extension out, since it does not rewrite payloads. The unstable order also changes the request prefix between sessions, which matters for prompt caching (H9); it is a follow-up for the subagents extension, not for the observer. |
| Can measuring change the request | Serializing a value runs any `toJSON` or getter on it, listing a Proxy's keys runs its traps, and rendering the system prompt runs getters other extensions put on its options. Very long strings take time to scan. | The observer reads own data properties of the `context_with_system` messages only, treats accessors and proxies as skipped values (`opaque-values-skipped`), counts strings over 64 KiB by length, and never reads the payload or renders the prompt. |
| Not observed in CE1 | Subagent child sessions, provider retries, provider response bodies, provider and model identifiers, Pi CLI sessions. | No identifier from Pi's model config is recorded: a shape check cannot prove a custom model ID is not a secret, and the session's own metadata already names its model. Child attribution is later work. The host never adds the observer to a Pi CLI session and always sets its child's tracing value to `off`, so even an observer the user loads by hand stays inert (CTX-08). |

Deviations from H19 and CA02:

- The record schema and attribution live in `resources/pi/context-trace.ts`, not `src/shared/context-engine/`. A packaged Pi extension can import only its siblings in `resources/pi/`, the same reason `question-tool.ts` lives there. The module imports nothing outside the language, so the host, the engine worker and, in CE2, the renderer can all import it.
- Until CE2 adds a setting, metadata tracing is a developer opt-in: `VOCS_CODE_CONTEXT_TRACE=metadata` in the app's environment. The host sets the child's value explicitly on every launch (`metadata` or `off`), so nothing is inherited.
- CE1 stores records as `context-trace.jsonl` in the session's folder in the app profile. The store is capped at 5,000 records and 4 MiB per session. Records that do not fit, or whose write fails, are dropped and counted; a write that fails part-way is cut back so the file stays whole lines, and if that also fails the store stops for the session. Retention and deletion controls are CE2.
- The observer can never stop a session. A missing observer file, or a missing `context-trace.ts` beside it, leaves tracing off with a warning. An observer that fails to load (for example, one that throws while Pi imports it) is dropped by the SDK worker, which starts the session without it; every other extension keeps the worker's rule that a load failure is fatal. Its registration is guarded as well.
- Records carry no identifier other than their `sequence`: an inference ID supplied by the worker could not be verified, so the host would be storing a value it cannot check.
- With tracing off, a notice that happens to start with the trace marker is handled exactly as before tracing existed (shown as information), so sessions that did not opt in are unchanged (CTX-08).

### CE3 notes

- The runner, tasks and first reference results are described in [docs/CONTEXT-BENCHMARK.md](../CONTEXT-BENCHMARK.md).
- vstack published the shared evaluation record on 9 December 2026 (vstack slice DI4, `schemas/eval-run.schema.json`). It is one record per experiment, not per run, so the runner writes it as `eval-run.json` beside the per-run rows, and `vstack eval` ingests it. `runs.jsonl` keeps the H10.5 shape plus `variable`, `grade` and `startedAt`, at `schemaVersion: 1`, as the detail behind each trial. Per-category context bytes are flat `metrics` entries (`bytes.<category>`), so `metrics` stays numbers or `null`. Missing usage is an `invalid` outcome with the reason in `limitations`, since H10.5 has no separate missing-data outcome; the shared record carries it as the trial category `missing-data`.
- The plan is fixed before the first run and stored as `plan.json`; a folder continues that plan and no other. The shared record is written only when every planned trial has a run, the working tree is clean and unchanged since the run began, the runs agree on what ran, and the tasks are the shipped ones. It is removed before a run is added and when a kept trace no longer checks out, and one run at a time holds the folder, so it never describes less than the folder holds. The folder itself is trusted: these checks are for accidents, and nothing in it is signed. Its usage fields carry only what the runner counted (provider requests and elapsed time): the scripted provider's token numbers are synthetic and stay in `runs.jsonl`. If vstack revises the shared record, the runner writes the new version under the new `schemaVersion`.
- The scripted provider reports a quarter of each request body's bytes as its prompt tokens, so token numbers are reproducible but not realistic. Bytes are measured.

### Open

- The live budget, task set, repeat count and correctness margin for the first paid baseline (CA07).
- Whether the pinned SDK guarantees extension order, which decides whether CA03's `partial` label can be lifted.
