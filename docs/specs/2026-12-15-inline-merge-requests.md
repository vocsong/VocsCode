# Inline merge requests

Status: approved · 2026-12-15 · S1 and S2 delivered together for owner review; extended for merge commits

When the remaining step on a GitHub PR is a human merge, leave the owner a summary and an explicit merge action in the transcript. The PR dialog remains available. A request is neither an approval nor a merge.

## Settled decisions

1. Cover every supported desktop harness now. Use one built-in `request_pr_merge` MCP tool where callable: Pi (CLI and SDK), Claude, Codex app-server, FreeHand, Antigravity and ACP agents that accept the server.
2. Cursor and Codex exec use an explicitly labeled, structured handoff in a completed assistant reply. Neither requires changing the harness's permissions. Treat both sources as suggestions, never as authority.
3. Post and return. The agent can finish without waiting, reports the handoff rather than success, and doesn't resume automatically. The card remains available after reopening the session.

Defaults: show the summary and reason a human is needed up front. Use GitHub's allowed squash or merge-commit defaults, expandable for inspection; offer both methods when both are allowed and default to a requested method when available, otherwise squash. Open the existing PR dialog for edits or other methods. No separate modal on the direct confirmation path.

## Behaviour

- **M1 · S1/S2.** Given a human-only merge step, app guidance tells the agent to request it with the canonical PR URL, reviewed full head SHA, base branch, concise summary and reason. The MCP tool accepts an optional preferred method (`SQUASH` or `MERGE`). Cursor and Codex exec keep their three-line handoff without a method; the owner can choose on the card. Routine merges, missing checks and explicit do-not-merge instructions are not prompts to merge. Tool acceptance never reports a completed merge. No general-purpose approval, shell command or GitHub write tool is added.
- **M2 · S1.** A valid suggestion in an ordinary desktop session produces a standalone card, outside collapsed work. The PR link, agent summary and reason are distinct from GitHub-verified repository, number, head branch, short SHA, base and proposed commit. Show **Confirm squash and merge** or **Confirm merge** for the selected allowed method, **Review PR** and **Dismiss**. No click, no mutation. Dismissal persists without a GitHub write.
- **M3 · S1.** Given a clean matching PR, one explicit desktop click runs the existing checked merge path once with the selected method and records the confirmed result, refreshes Git state and retires the action. On error show the error, never infer success or retry automatically. A changed head or base, unavailable method, blocked or unverified state or failed checks leaves review available but no direct merge. Recheck at submission; send GitHub the expected head.
- **M4 · S1/S2.** A pending card survives reopen, but copied, imported, stale and already resolved cards do not authorize a merge. No actions from ordinary links, streaming or quoted examples, tool logs, remote control, managed jobs or view-only clients. No passive merge from a permission mode. Follow existing tool switches, permissions and session ownership.
- **M5 · S2.** With a supported tool call or a valid final handoff on the two fallback harnesses, show the same card exactly once. No waiting tool, background agent or provider credit is needed to act later. A malformed handoff remains text. Do not expose an approval resolver to agents.

## Test seams

- M1/M5: offline tool discovery and calls, prompt and per-adapter fixtures, successful and rejected handoffs. These prove app delivery, not that every vendor model follows guidance.
- M2–M4: transcript grouping, persistence, ownership and IPC tests; fake GitHub GraphQL previews and mutation capture for stale targets, denied, duplicate, failure and success paths. No real merge.
- S2 owns integrated acceptance: guarded Electron on the built app, including reopen after the turn, inspect, dismiss, click exactly once, verify payload, durable result and unchanged PR dialog. Run the base policy's selected static, offline, formal and affected E2E checks. Report live-provider gaps separately.

## Prior art

PR dialog merge preview and confirmation; app-owned MCP server resolution; transcript visual blocks and structured question grouping; session transcript persistence.

## Slices

| ID | Slice | Depends on | Owns | Acceptance | Layers |
| --- | --- | --- | --- | --- | --- |
| S1 | Durable card and checked desktop action, including reply handoff | — | `src/shared/`, `src/main/session*`, `src/main/handlers/`, `src/main/git/`, `src/renderer/`, corresponding tests | M2–M4, fallback M1/M5 | L0–L2 and selected formal |
| S2 | Agent tool, harness delivery and usage guidance | S1 | `resources/mcp/`, `src/main/mcp/`, `src/main/app-instructions.ts`, built-in registration, adapter tests and docs | M1/M5 and integrated M1–M5 | L0–L2 and selected formal |

- [ ] S1: desktop card and fallback
- [ ] S2: callable tool and integrated acceptance

## Out of scope

Auto-approval, admin bypass, release automation, changing existing merge holds, merging from remote clients, parsing arbitrary PR mentions, or merging in response to a tool call alone.

## Open

None.
