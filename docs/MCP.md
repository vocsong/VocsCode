# MCP support

For setup, connector sources, access limits and reconnect behaviour, see [Connectors](CONNECTORS.md).

Design reasons and not-yet-enforced rules for MCP servers in Vocs Code. Behaviour lives in
`src/main/mcp/` and the suites named in each section. Section numbers are stable because source
comments cite them; sections 3, 7, 10 and 12 were removed.

## 1. The idea

Let a user attach Model Context Protocol servers to their agents once, in Vocs Code, and have
every harness that can take them pick them up, instead of maintaining the same server in each
harness's own config. Two scopes, mirroring how the harnesses think about it:

- **Global** — servers the user wants everywhere, managed on the MCP sidebar page.
- **Repo** — servers that belong to a project, defined in a file in the repo so teammates get
  them, managed from the MCP tab in the right panel's lower strip.

The promise is the one Skills makes: one place to see and edit what each harness will load, plus
the ability to move a definition between harnesses.

## 2. Two scopes — decision: sidebar page + right-panel tab

The per-session effective set: `src/main/mcp/effective.ts`, `tests/mcp.test.ts`.

## 4. Data model

Types: `src/shared/mcp-types.ts`. How each harness takes servers: `src/shared/harness-meta.ts`,
`tests/mcp.test.ts`.

## 5. Where config lives

The repo file is `.mcp.json` at the repo root, not `.vocs-code/mcp.json`. The app writes
`.vocs-code/` into `.git/info/exclude`, so anything there is local-only. A committed, team-shared
file needs a path git sees, and `.mcp.json` is one Claude Code already loads and every other
tool's import dialog understands. The cost is that it is nominally Claude's file.

## 6. Per-harness injection

- Do not set `strictMcpConfig` on a Claude session: it would drop the user's own `~/.claude.json`
  servers and plugin servers. No check enforces this yet.
- Codex exec loads the servers but cannot call their tools, because the adapter runs with
  `approvalPolicy: 'never'`. Making them callable means auto-approving MCP tool calls in a harness
  with no approval UI, which is a permission decision for the user, not a default.

Dialects: `src/main/mcp/effective.ts`.
Pi bridge: `resources/pi/vocs-code-mcp.ts`. Codex suppression of app-owned names:
`src/main/harness/codex-mcp-config.ts`.

### Bot tools

`vocs-bots` gives a Claude or Pi bot's conversation its own tools (jobs, merging, memory, follow-ups, suggestions, questions on cards). Only that
conversation gets it, and it gets no other server. The stdio process relays to a loopback endpoint bound to the running
conversation; the app checks each call against the bot, its projects and who started the turn. It has no switch in the MCP page.
Job sessions keep the project's ordinary servers, without `vocs-merge`.

### Merge request cards

`vocs-merge` exposes only `request_pr_merge` in Pi, Claude, Codex app-server, FreeHand, Vocs Harness and
ACP clients (including Antigravity) that accept the server. Its runtime-scoped loopback
capability posts a summary and reason with a canonical PR URL, reviewed head SHA and base, plus
an optional preferred squash or merge-commit method. It cannot resolve cards, read GitHub
credentials, or merge. Calls use normal tool permissions. Plan, controlled and managed sessions
cannot post cards. The built-in switches apply to posting.

Cursor and Codex exec instead end a completed reply with a separate three-line paragraph:
`Merge handoff: <URL> @ <40-character SHA> -> <base>`, `Summary: <change>`, `Why you: <reason>`.
This is untrusted text, not an approval. Only the owner's desktop confirmation can submit the
selected GitHub squash or merge-commit draft from the card. The card offers both methods when
GitHub allows both, defaults to a requested method when available, and otherwise prefers squash.
Review PR opens the normal dialog for edits or other methods.

## 8. Trust, secrets, approvals

**Repo servers are inert until enabled.** A cloned repo's `.mcp.json` is arbitrary code that
would run at session start, so a repo server stays off until the user enables it for that repo.
Global servers are on everywhere by default because the user typed them in; they can still be
switched off per repo.

**Secrets.** Log lines must not carry resolved `${VAR}` values; no check enforces this yet.
Resolution and the per-harness secret channel: `src/main/mcp/effective.ts`, `tests/mcp.test.ts`.

**Tool calls.** Gating and the read-only allowlist for the app's own servers:
`src/shared/builtin-tools.ts`, `tests/permission-tiers.test.ts`, `tests/pi-mcp-builtin-trust.test.ts`.

**Memory gateway.** See [Local Knowledge and Memory](INTELLIGENCE.md).

## 9. Windows notes

Shim normalisation: `normalizeStdio` in `src/main/mcp/effective.ts`, `tests/mcp.test.ts`,
`tests/mcp-client.test.ts`. ACP's absolute stdio command: `src/main/harness/acp-launch.ts`.

## 11. Decisions and open questions

All implemented. The Claude questions that were open (same-name dedupe with the project's
`.mcp.json`, project-scope loading in SDK mode) are answered where the adapter injects servers,
in `src/main/harness/claude.ts`.

## 13. Built-in GitNexus, one shared server

GitNexus keeps all indexes in one global registry and its `mcp` command serves every entry, with
no scoping flag, so confining a session to its own repo's index is the app's job. Sessions reach
the one shared server only through a per-session scope proxy. Isolation is policy rather than
construction: the proxy is the security boundary and must cover every cross-repo surface GitNexus
exposes. Nothing checks it against tools GitNexus adds later.

Server: `src/main/mcp/shared-server.ts`. Proxy: `resources/mcp/gitnexus-scope.mjs`,
`tests/gitnexus-scope.test.ts`. Reserved names: `src/shared/mcp-ids.ts`,
`tests/mcp-reserved-ids.test.ts`. Index freshness: `src/main/mcp/indexer.ts`,
`tests/gitnexus-indexer.test.ts`.

Passive index refreshes run at low priority, once per commit, and only for the project's own checkout.
A session's tools are pinned to that index, also in a worktree, so a worktree never gets one by itself.
Re-index always runs, and stops a passive run that is in its way.

## 14. Built-in Cua Driver — computer use

- **Never silent.** Vocs Code never bundles the driver, never installs it without a confirmation
  that repeats the command, and never updates it on its own.
- **Two gates.** Vocs Code's per-call approval is separate from Cua's per-action authorization
  inside its runtime.

Code: `src/main/mcp/cua.ts`, `tests/cua.test.ts`. Design: [CUA-COMPUTER-USE.md](CUA-COMPUTER-USE.md).

### Native OAuth foundation (opt-in, main process only)

Browser-only Hub catalog endpoints must not be accessed by copying browser cookies into this
client. Code: `src/main/mcp/oauth.ts`, `tests/mcp-oauth.test.ts`,
`tests/mcp-oauth-transport-race.test.ts`.

### Vocs MCP Hub connections (app-owned `vocs-openrouter`)

Code: `src/main/vocs-hub.ts`, `tests/vocs-hub.test.ts`.
