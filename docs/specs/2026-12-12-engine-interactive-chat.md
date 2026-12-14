# Engine S5: interactive subscription chat

Status: foreground plan approved by owner · 12 December 2026. Integration requires separate owner review of the subscription boundary, including who establishes profile isolation.

Extend [S5](2026-12-06-vocs-engine.md) beyond a fixed smoke prompt. The owner can ask a question, follow up and reopen the Session without granting an automated client access to a subscription. [ECO-P4](https://github.com/vocsong/VocsCode/pull/958) implementation still waits for ENG-10 and ENG-11.

## Settled decisions

1. General interactive chat, not a canned proof. Authorize each turn separately and persist the selected route per Session. Keep existing Sessions on offline Pi.
2. Text only. No local or provider tools, commands, edits, MCP, hooks or skill expansion. A request to use a tool is not an approval opportunity. Block a provider before sending input if the runtime cannot enforce this restriction. A prompt instruction, plan mode, sandbox flag or permission callback alone is insufficient.
3. No account use during development. Only the owner initiates live proof on VOCS-PC, then clean Linux. A readiness result is not a successful turn or proof of billing.

## Approved defaults and behaviour

**Entry.** Add a foreground `chat` mode to the existing engine CLI. It holds the same exclusive engine lock as `serve` and runs the same store, reducer and supervised worker loop, without draining the public mailbox. Require the original local owner grant, a dedicated initialized profile and a disposable empty working directory. The owner must initialize dedicated private state and a dedicated provider profile before use. Only the owner can establish that those directories are not shared with another application; the engine checks the grant, binding and workspace, not exclusive use of a provider login. Require attached terminal input and output; take neither prompts nor consent from arguments, files, environment or mailbox. This is a direct-user product boundary, not protection from hostile software running as that OS user.

**Admission.** Accept multiline input with an explicit end marker. Display the exact pending text (escape terminal control characters), route, model, Session identity and scope; require fresh positive confirmation for that turn. Discard buffered pasted confirmations, EOF, refusal and stale confirmations. Recheck owner grant, route and revision at dispatch. Issue a fresh intent per confirmed submission; preserve idempotent receipts and writer fencing. No prompt on startup, history replay, reconnect, worker retry or provider change. Escape untrusted terminal output as well.

**Binding.** Store the immutable route, provider profile reference (never credentials), model and text-only policy with Session creation in one transaction. Mark existing Sessions offline in a forward migration. Reject a changed binding, incompatible version or wrong profile, including through ordinary `serve`; never dispatch a live Session through Pi or vice versa. Use a workspace-scoped Job Session, not a Bot Session. General grants and mailbox requests cannot create, control, prompt or approve live Sessions. Reopen displays journal history without starting a provider. Follow-ups reuse the verified native conversation; if continuity cannot be established, offer a new Session rather than silently replaying history or claiming resume.

**Execution.** Use the installed official CLI selected by the owner and the same verified environment for readiness and launch. Recheck actual account/backend provenance before releasing text. No alternate endpoint, API-key fallback, paid fast mode or prompt-bearing diagnostics. Use the existing normalized `SessionEvent` stream and terminal worker outcomes. If transport is lost after dispatch, report uncertainty and fence the writer; never retry automatically. Stop and confirm descendant termination on exit. No automatic continuation from an unknown outcome.

**Provider boundaries.** Claude Code: use the existing Agent SDK with an explicit executable, empty built-in tool list, isolated settings, strict empty MCP config and denial callback. Require verified first-party subscription provenance on the actual query before feeding its input stream; reject missing evidence. Antigravity: use unmodified `agy acp`, scrub inherited key/ADC overrides, verify signed-in ACP readiness and require enforceable no-tool support. No client filesystem/terminal capabilities or MCP. Deny all permission requests. The installed CLI help does not establish a no-tools guarantee; ship an explicit unavailable reason until qualified. Only the ACP prompt result can establish normal completion. No other provider is substituted.

## Acceptance and test seams

| ID | Starting fixture and action | Expected result | Owner and seam |
| --- | --- | --- | --- |
| IC-01 | Migrate an offline store; create live Session, restart and change provider, model or profile | Old Sessions remain Pi; live binding survives; conflicting dispatch denied before launch, including through mailbox | Store · migration and process tests |
| IC-02 | Bot, delegated grant, redirected input, pasted consent, stale revision, EOF or revoked owner | No live admission or provider prompt | CLI · process and terminal harness |
| IC-03 | Confirm two distinct free-form turns, duplicate first receipt request, reopen offline | Exactly two prompts, ordered normalized replies, same Session, no replay; missing native continuity explicitly reported | Engine · scripted terminal and synthetic worker |
| IC-04 | Fake Claude CLI with valid subscription, then API key, custom endpoint, missing provenance and tool-enabled settings | Only proven text-only subscription receives input; other cases emit bounded reasons without secrets | Adapters · bundled worker with fake executable |
| IC-05 | Fake ACP server, saved sign-in plus ambient overrides, no verifiable tool disablement | No prompt, no alternative route; require separately proven restrictive configuration and ACP terminal result for positive qualification | Adapters · fake ACP traffic audit |
| IC-06 | Interrupt, lose stream or crash with active descendant; inject terminal escape sequences | No forged confirmation, automatic second turn, false completion or successor before confirmed stop | Runtime · fault-injected process E2E |
| IC-07 | Package on Windows and Linux; exercise both modes and unavailable cases | Offline Pi unaffected, no checkout dependency, no real account access; record unsupported routes individually | Release QA · package smoke |
| IC-08 | Owner runs ENG-10 then ENG-11 for each eligible route | Record per-machine route evidence, one synthetic turn and same-Session reopen; blocked is not passed | Owner + QA · live runbook |

## Prior art

Reuse the [engine acceptance fixtures](../ENGINE.md), transactional store, worker supervisor, CLI doctor, Claude subscription checks and Antigravity ACP sign-in probe. Preserve desktop behaviour. Fake processes prove input gating and normalization, not vendor terms, account entitlement or actual confinement.

## Slices

| ID | Deliverable | Depends on | Owns | Proof |
| --- | --- | --- | --- | --- |
| I1 | Durable route binding and mailbox refusal | — | `engine/store/`, `engine/cli/src/serve.rs`, `engine/cli/tests/` | IC-01 · L0/L1/process |
| I2 | Foreground owner loop and worker contract with fake provider | I1 | `engine/cli/`, `engine/protocol/`, `engine/runner/`, `src/engine-worker/`, `tests/engine-worker*` | IC-02/03/06 · L0/L1/process |
| I3 | Claude text-only launch, provenance and events | I2 | `src/engine-worker/claude*`, `tests/engine-claude*`, `tests/fixtures/engine-claude/` | IC-04 · L0/L1/bundle |
| I4 | Antigravity qualification gate and ACP fixtures | I2 | `src/engine-worker/antigravity*`, `tests/engine-antigravity*`, `tests/fixtures/engine-antigravity/` | IC-05 · L0/L1/bundle |
| I5 | Wire qualified routes, package, runbook and integrated proof | I3, I4 | `src/engine-worker/index.ts`, `scripts/*engine*`, `engine/cli/`, `docs/ENGINE.md` | IC-01–08 · L0/L1/L2/live |

- [x] I1 Bind and fence routes
- [x] I2 Confirm each terminal turn
- [x] I3 Verify Claude before input (offline fixtures only)
- [x] I4 Qualify or explicitly block Antigravity (blocked)
- [ ] I5 Release QA repeats integrated checks on develop; owner records live results separately

## Out of scope

Desktop changes, remote chat, assistants driving subscriptions, unattended jobs, tool approvals, credential copying, automatic billing fallback and guest implementation. No new dependency is approved by this plan. Permission and secrets changes require owner review before merge.
