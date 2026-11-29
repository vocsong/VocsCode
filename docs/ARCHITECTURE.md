# Architecture & Harness Reference

Technical reference moved out of the README. For the friendly overview, read the [README](../README.md).

## Source layout

```
src/shared        types, IPC contract, harness metadata, diff parser, theme catalogue + terminal palette, interface modes (no runtime deps)
src/main
  harness/        adapters → normalized SessionEvent stream
    claude.ts + claude-{provider,gateway-mcp,subscription,ongoing,usage,tools,subagents}.ts   Agent SDK query() with streaming input, canUseTool approvals, file-change hooks
    codex-app-server.ts + codex-{models,provider,items,usage,skills,mcp-config,quota}.ts + jsonrpc.ts   Codex app-server client (thread/turn/item notifications, approval requests)
    codex-exec.ts SDK fallback
    cursor.ts     @cursor/sdk, local runtime; sandbox + plan-mode allowlist instead of approvals
    pi.ts + pi-{models,launch,subagents,usage}.ts   pi RPC protocol; resources/pi/vocs-code-approvals.ts is the extension that adds approvals
    provider-env.ts  shared provider-id → API-key env var map used by Pi, ACP, and registry model discovery
    acp.ts + acp-{config,elicitation,events,launch,ongoing}.ts   Agent Client Protocol client (Google Antigravity and generic ACP agents)
    antigravity.ts  Antigravity CLI settings, account probe and quota decoding
    native/       provider-neutral agent loop, tools, Anthropic + OpenAI-compatible drivers
  mission-mode/   Mission mode (docs/MISSION-MODE.md): service + {format,delivery,lead-setup,git-actions}
                  (mission record, Lead/Builder lifecycle, idle-boundary inbox delivery, worktree setup,
                  publish/land/clean orchestration, limits, restart), gateway + tools (loopback Mission
                  tool server, role-bound tokens), approvals (Builder request classifier), git-ops
                  (worktrees, ff landing, cleanup, push/PR), prompts and report;
                  resources/mcp/vocs-mission.mjs is its stdio client
  assignments/    Assignments (docs/ASSIGNMENTS.md): service (one record per Assignment, single
                  serialized writer, rev per saved change, Classic Assignment per mission), audit
                  (append-only monthly JSONL segments under <userData>/assignments/audit), policy
                  (.github/vocs-code-policy.json read at a pinned commit) and checks (the app-run
                  check runner: scrubbed environment, one commit, verification records)
  legacy-mission.ts   removes the retired Mission feature's coordination data from userData on startup
  process-tracker.ts + process-snapshot.ts + process-context.ts   the Processes panel: every process
                  the app started (sampled tree under main, saved for the next run), who it works for, and ending it;
                  the Windows table reader (and per-session Job Objects) is resources/processes/windows-process-snapshot.ps1
  models/         provider clients and model discovery, with offline catalogs and pricing
  model-catalog-cache.ts   <userData>/model-catalog-cache.json: each harness's last clean
                  `harness:models` discovery, reused for 7 days while its settings/runtime fingerprint
                  matches; Recheck passes `refresh`, and a sign-in, install or key change clears it
  dictation/      composer voice to text: a provider's transcription endpoint (cloud.ts), or whisper.cpp's
                  server downloaded into <userData>/dictation and run on loopback while in use (local.ts)
  util/           fs and async helpers shared by the adapters (no Electron imports)
  session-manager.ts + session-{types,git-state,compaction,goal,fork,stream,title}.ts   sessions, transcripts, approvals, goals, compaction, forking, git/PR polling, worktrees
  knowledge/      Layer 2 project knowledge: markdown wiki store, scored retrieval, synthesis and
                  distillation jobs, publish (docs/MEMORY.md); resources/mcp/vocs-memory.mjs is
                  the stdio MCP server every harness reaches it through
  intelligence/   Vocs Intelligence Core: service + {scope,retrieval,recording,promotion,reflection}
                  (project identity, permission-scoped federated retrieval, drafts/recording,
                  cross-project promotions, session reflection), memory-store, registry, gateway,
                  graphify + graph-snapshot, passive-learning, and usage tracking
  runtime.ts      binary discovery (PATH, app runtime dir, bundled), the npm update check, doctor, installer
  secrets.ts      API keys encrypted at rest via Electron safeStorage
  terminal.ts     PTY tabs (node-pty) mirrored by headless xterm for snapshots, flow control, restore
  handlers.ts + handlers/   transport-agnostic IPC handler registry (Electron-free, unit-tested in Node), split by domain (app, settings-providers, harnesses, mcp-cua, sessions, account-remote, git-fs, knowledge-terminal)
  web-server.ts   localhost web client (VOCS_CODE_WEB=1): serves the built renderer, bridges the registry over WebSocket
  analytics.ts + analytics-migrations.ts + analytics-executions.ts   usage ledger, stat-gated startup replay, one-time repairs, execution log
  git.ts / settings.ts / store.ts / ipc.ts / index.ts / window.ts / shutdown.ts / windows-shell-identity.ts   (ipc.ts binds handlers.ts to ipcMain; window.ts, shutdown.ts, windows-shell-identity.ts hold Electron shell/lifecycle mechanics)
src/preload       contextBridge (window.harness)
src/renderer      React 19 + zustand UI
  components/     sidebar, transcript, composer, diff view, terminal panel, settings, command palette
    git/          Git panel modules used by BranchesTab.tsx (useGitPanelPolling, BranchList, WorktreeList, GitHubLists, GitItemDialogs)
    transcript/   Transcript modules re-exported by Transcript.tsx (grouping, shared, ApprovalCard, ToolCards, MessageViews, Groups)
    settings/     modular Settings sections (appearance, general, sessions, terminal, providers, harnesses, shortcuts, remote, about)
    SessionTitle.tsx  shared desktop and web session label with a harness pill and project | session name
    analytics/    the usage dashboard: tabs, view model (model.ts) and the SVG chart primitives (charts.tsx)
  styles.css      @layer entry importing modular stylesheets under styles/ (tokens, reset, layout, primitives, sidebar, conversation, panel, dialogs, views, themes/)
  terminal/       xterm.js instances kept alive outside React (host.ts)
  theme.ts        injects the data-driven palettes and applies the active theme to <html>
  ui-mode.ts      the interface mode (Standard or Zen) as React reads it; theme.ts applies it as <html data-ui>
  ui-zen.css      the Zen layout in @layer modes: CSS over the standard component tree, so a switch never remounts anything (docs/INTERFACE-MODES.md)
  store.ts        session/layout/host Zustand store composed from slices under store/; api.ts wraps the preload bridge
  settings-nav.ts deep-link navigation into Settings sections without circular imports with SettingsView
  panes.ts        the split view's session pane model and the separate, transient file drawer target; components/SessionPanes.tsx renders the split
  file-open.ts    where a session's files are read from and how outside paths are only revealed; components/FilePreviewPane.tsx previews
src/web           the browser shell at code.vocs.io/app (plain Vite build into relay/public/app)
  transport/      RelayTransport (window.harness over the e2e session, local `can` gate) + mirror backend + IndexedDB vault
  shell/          WebApp root, connection state, account probe, viewport keyboard inset
  screens/        pairing, Connect with Vocs, sessions home, one session
  sheets/         bottom sheets: computers, devices, new session, terminal
  terminal/       the live terminal: stream controller, headless-xterm screen model, key mapping, view
  components/     web composer, session header, status chip, connection banner
resources/pi      extensions loaded into pi at spawn time: approvals, tools, subagents and the MCP bridge

resources/processes the read-only Windows process-table reader (Toolhelp snapshot) behind the Processes panel
resources/skills  built-in skills: housekeep (embedded) and the v* playbooks (docs/specs/2026-11-29-vocs-playbooks.md),
                  embedded by main/skill-pack-bundle.ts and synced into harness skill folders by main/skill-pack.ts
                  (manifest .vocs-code-skills.json; edited copies are never overwritten). Repo overlays: .vocs/playbooks/
tests             unit + format + review-fixes run offline; smoke and e2e are opt-in
```

## Transcript collapse

`Transcript.tsx` (`groupTranscript`) keeps everything written for the reader on screen and collapses
only machinery. Every assistant row that carries prose is a message and is never collapsed,
whatever `phase` its harness gave it and whether or not a tool call follows. The steps between two
messages — tool calls, permission approvals, plans, with the thinking and info-level notices among them —
collapse into one **Worked** header per stretch, so a turn reads message, work, message, work,
answer. Structured questions stay in place with their saved answers, even after reopening the
session. User rows, turn footers and warnings/errors also stay visible.

The adapters differ in what they emit, and the renderer is where that is evened out, so a turn
looks the same on every harness and when a saved transcript is reopened:

- **Phase.** Codex app-server labels prose `commentary` or `final`, Codex exec labels all of it
  `final`, the other adapters label nothing. Phase does not decide visibility; only `plan` is
  styled.
- **Thinking.** Claude, Cursor, Pi, ACP and native put reasoning on the row of the prose it
  precedes; the Codex adapters emit it as a row of its own. Either way it is one collapsed
  "Thinking" toggle, open only while it streams: reasoning that leads into a message sits directly
  above that message, reasoning among steps collapses with them.
- **Empty rows.** A row with no prose and no visible thinking (Pi leaves one for a tool-only
  message; any row with thinking hidden) makes no row.

A header needs a step behind it: thinking or a notice with no step beside it stays a row of its
own, never a "Worked" over nothing. Work in flight stays open until the next message starts. The
turn's duration is shown on a header only when the turn worked in a single stretch; otherwise it
stays on the turn footer.

## Transcript file references

Chat file links open in Files within the session's `cwd` (the worktree checkout, not the
original project root). `fs:resolve` checks the exact relative file first, then searches for
whole-component suffix matches: `tools.ts` can resolve to `src/app/api/mcp/tools.ts`, and
`api/mcp/tools.ts` retains its directory context. One match opens automatically; multiple
matches require the user to choose a full path. Line numbers survive both paths.

Fallback discovery skips dependency/generated directories (`node_modules`, `.git`, `dist`,
`out`, `build`, `.next`, `.venv`, `venv`, `target`, `.vocs-code`) and does not follow symlinks.
Exact contained paths there still open. Scans are bounded to 50,000 entries and fewer than
100 matches; incomplete or unreadable scans ask for a full path instead of guessing.
Absolute paths outside the session are never remapped into it. Resolution and reads use the
session's own workspace; no sibling checkout or project-root fallback is allowed.
Transports without `fs:resolve` retain exact-path opening. Lookup and read failures stay in a
single inline drawer notice with Retry and Copy path. An existing preview keeps its content and
editor position when the next request fails within the same workspace.

## Transcript pull request links

In a desktop session with the Git panel, a GitHub PR overview link opens Git → PR and shows the
linked request's description and conversation. `git:pullRequest` validates the URL in the main
process and uses `gh pr view` with the canonical URL, independent of the session's checkout and
its 100-item PR list. The link preview offers **Open on GitHub** and leaves merge actions with
the repo's own PR rows. Pending results are discarded when the preview closes or its session
loses the Git panel.

## Harness matrix

| Harness | Engine | Approvals | Models | MCP |
| --- | --- | --- | --- | --- |
| **Claude Agent SDK** | `@anthropic-ai/claude-agent-sdk` (Claude Code loop, hooks, MCP, checkpoints) | interactive (`canUseTool`) | a short-lived `supportedModels()` probe of the selected Claude runtime/login, started with the endpoint and key a session gets, followed by the saved/static rows it did not list (the whole saved/static catalog when the probe fails), plus every provider with an Anthropic-format endpoint (OpenRouter, DeepSeek, OpenCode Go, or an anthropic-kind gateway); the endpoint follows the selected model's provider, with Bedrock/Vertex/Foundry via env | injected (`options.mcpServers`) |
| **Codex (app-server)** | `codex app-server` JSON-RPC — the same engine as the Codex desktop app | interactive (command + file-change requests), steer, interrupt | all pages of Codex's dynamic `model/list` (static fallback only), plus every enabled OpenAI-wire provider (OpenRouter, DeepSeek, OpenCode Go, Groq, …), registered per session as a `model_providers` entry using the Responses API | injected (`config.mcp_servers`) |
| **Codex (exec SDK)** | `@openai/codex-sdk` | none — sandbox mode is the boundary | all pages of Codex's dynamic `model/list` via a short-lived app-server probe (static fallback only) | injected (`config.mcp_servers`; secrets via the environment) — Codex declines MCP tool calls under this adapter's `approvalPolicy: never` |
| **Cursor** | `@cursor/sdk` (same agent loop as the Cursor app/CLI, local runtime) | none — Cursor's sandbox + Plan-mode read-only tool allowlist are the boundary | `Cursor.models.list()`, billed to the Cursor plan | inherited — Cursor reads its own `mcp.json`; import/export only |
| **Pi** | `pi --mode rpc` + bundled approvals and MCP-bridge extensions | interactive | pi's registry plus the app's bundled catalogs for every provider pi already lists (Anthropic, OpenAI, Codex OAuth, Google, DeepSeek, OpenRouter, OpenCode Go, Ollama, custom) | injected — the bridge extension registers each MCP tool with pi |
| **Google Antigravity** | Google's `agy acp` over stdio, using the saved Google sign-in | every mode: the CLI's strict tool policy routes each tool call to the ACP client policy; Plan also sets the vendor `plan` mode | account-advertised Gemini models and thinking levels after connection | stdio servers injected through `session/new.mcpServers` |
| **ACP agent** | Agent Client Protocol over stdio: **DeepSeek Harness** (`dsh --profile acp`), Claude Agent ACP, Codex ACP, Pi ACP, Gemini CLI, anything else | interactive (`session/request_permission`) | agent-advertised config options | injected (`session/new.mcpServers`) |
| **Native loop** | built-in loop with bash / read / write / edit / glob / grep | interactive | Anthropic API or any OpenAI-compatible endpoint (OpenAI, DeepSeek, OpenRouter, OpenCode Go, Ollama, LM Studio, Groq, xAI, Mistral, Gemini) | client — the app runs the MCP client itself |

Ordinary **Pi Steer interrupts the active run**, waits for cancellation and turn bookkeeping to
settle, then admits the directive as a fresh prompt. Queue remains non-interrupting and FIFO;
`PiAdapter` retains full follow-up payloads (including images) outside Pi until dispatch. This is
intentional: Pi's native steering waits for a whole tool batch, and Pi 0.85.1 can consume queued
input under an already-aborted signal. Admission is serialized, not model responses, so rapid
steers are each submitted once without dropping earlier directives. Pending old-run approvals are
denied; late old-run dialogs cannot acquire a new grant. Cancellation failure refuses the new
prompt rather than running it beside unproven old work. Normalized turn completion uses
`agent_settled`, not intermediate `agent_end`; delayed stats cannot overwrite a newer run. The Pi
MCP bridge propagates per-call
cancellation without closing shared connections; remote cancellation is advisory, not proof that a
remote mutation or its side effects stopped.

Claude catalogs map every SDK row to the canonical wire id it resolves to, the recommended `default`
included: that row leads as `<model> (recommended)` and is the New Session preselection, so a saved
Claude selection is always a concrete version, never the moving alias. A `default` the runtime does
not resolve is dropped, and so is `opusplan` (Opus Plan Mode is not supported: it is a mode, and it
resolves to its execution model, so a pin would mislabel a plain Sonnet session). The rows then deduplicate by `(provider, id)`, keeping first-occurrence order
and metadata. Deduplication applies to pre-session discovery, active-session model events/listing,
and saved-catalog fallback. Distinct providers and explicit context variants remain separate;
catalog refresh does not rewrite a session's pinned selection.

A model's `supportedEfforts` has three states, and adapters must keep them apart: a list offers
exactly those levels; `[]` means the model takes no effort, so the New Session select and the
composer's effort control are disabled, `/effort` is refused, and the dialog neither submits nor remembers an effort level.
It persists `SessionConfig.effort: null` to explicitly omit effort at the adapter boundary, including
after restart, without clearing the app/folder preference. An absent config effort still inherits the
app preference; a later explicit session effort replaces the omission. `supportedEfforts: undefined`
is unknown and offers the harness's scale (`capabilities.effortLevels`, else every level). Claude Code
omits the SDK's effort fields for a model without effort rather than sending `supportsEffort: false`,
so a Claude row without them becomes `[]` only when another row in the same `supportedModels()`
answer carries them; a runtime that reports them on no row leaves every model unknown. An ACP effort
option with no level the app models stays unknown too.

The desktop composer footer stays on one row, including narrow split panes. Its model pill uses
catalog display text (or the model id), with the full `provider/model` identity in its accessible
label, tooltip and menu. The menu shows Favourite models, the available Reasoning Effort levels,
and Fast Mode On/Off together; More models opens the searchable catalog. Model and permission
buttons fit their labels. Their popups align to the button's left edge unless the edge of the
composer leaves too little room. Steer is primary while running, with Queue in its adjacent menu;
queue-only harnesses get one Queue button. Composer options holds dictation's Cloud/Local selector,
attachments, cost/context details and queued-message counts. Narrow widths rely on that menu for
secondary controls, but the context meter stays visible while Usage is selected so it can close the
panel again.

**Fast mode is a separate, per-session premium-speed preference**, not a reasoning level. The
New Session dialog and composer's model menu expose `SessionConfig.fastMode` (off by default), with a
cost warning before opt-in. `shared/fast-mode.ts` limits candidates to first-party OpenAI GPT-5/6
(excluding Spark) and supported Anthropic Opus models; gateways, Cursor and ACP are not supported. Account entitlement is still the provider's decision. Idle-session changes go
through `sessions:setFastMode`; the manager refuses busy transitions and rolls back failed writes.
A model switch to an incompatible route requires turning Fast mode off first. Same-harness forks
retain the preference; cross-harness forks start at standard speed.

Adapters translate the preference at their own boundary: Codex uses `serviceTier`/`service_tier`,
Claude explicitly opts in through SDK settings/flag settings, the native loop sends the provider's
speed field, and Pi's bundled fast-mode extension modifies provider payloads and Anthropic beta
headers. `SessionMeta.fastModeStatus` is observational: `requested` is not `on`. Only provider/runtime
evidence may report `on`, `cooldown` or `unavailable`; restart and fork reset stale observations.
No adapter changes reasoning effort or silently retries a failed premium request at another tier.
Pi estimates completed Fast requests using published rates where possible. Where those rates are
unavailable, analytics uses 2x Pi's standard cost estimate for that request and shows a warning.
Neither estimate confirms the provider's actual charges.

Both Codex harnesses discover their pre-session models through a short-lived app-server probe,
following every `model/list` page rather than treating the bundled catalog as authoritative. The
active app-server uses the same paginated discovery, and exec SDK model listing uses the one-shot
probe too. Static Codex models are only a fallback when live discovery is unavailable or empty.

**Pi's tool set is Vocs Code's, on Pi's implementations.** `resources/pi/vocs-code-tools.ts`
registers Pi's own `grep`, `find` and `ls` definitions under the names `rg`, `glob` and `ls`, so a Pi
session starts with `read, bash, edit, write, rg, glob, ls, ask_user` active and never needs a shell to search
or list. They are extension tools, which is what makes them active by default while still honouring
`--tools`, `--exclude-tools` and `--no-tools`; a `--tools` allowlist could not express that default
because it also filters MCP and subagent tools. Pi's built-in `grep`/`find` stay inactive, and
delegated Pi subagents — separate in-process sessions with per-agent tool lists — keep them.

**Structured questions are distinct from tool permissions.** Ordinary Pi sessions expose the
app-owned `ask_user` tool through `vocs-code-tools.ts` / `question-tool.ts`. It asks one question at
a time with optional described choices, a typed alternative and additional context. Pi's built-in
tool set has no question tool, and its example TUI `custom()` dialogs do not work in RPC mode; the
app uses a bounded, versioned, nonce-bound `VCODE_QUESTION::` select envelope instead. The adapter
normalizes it into the same question card as Claude's `AskUserQuestion`, Codex's
`requestUserInput`, and ACP's `elicitation/create` (`mode: "form"`, used by Google Antigravity's
`ask_question`), then returns answer and context separately in a JSON RPC value. Cancellation,
malformed/stale replies and unavailable UI never become fabricated user choices. A question is not
a permission grant, including in Full access. Subagent/Vox Bot runtimes do not gain this tool.

Question cards show option descriptions upfront, support single-select and multi-select choices,
keep optional context separate from choosing or
typing an answer, and retain the submitted choice/context in compact history. Empty structured
answers cannot be submitted. Pi's serialized response budget is validated in the card and by
SessionManager before the pending dialog is consumed, so an oversized pasted response remains
editable and can be corrected instead of becoming an irreversible tool error. `ApprovalDecision`
continues to store raw `answers` (plus `multiAnswers` for multi-select questions) and `note`; Claude and Codex append the note as explicitly labeled
model-facing context at their adapter boundary, and ACP form elicitations with companion `_other`
fields route typed alternatives and optional context through those fields (forms without `_other`
set `supportsQuestionComment: false`). Skip never forwards a stale selected choice. Raw
third-party Pi dialogs can require exact scalar values, so their normalized requests set
`supportsQuestionComment: false` instead of offering a comment field that would be discarded or
corrupt an extension's response. Ordinary tool-permission note semantics are unchanged.

Delegated agents differ too. A Claude session's subagents run on the **session's own model**: the
adapter sets `CLAUDE_CODE_SUBAGENT_MODEL` to it and, while the project pins no model of its own,
`CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` alongside it. The pair is required — Claude Code's built-ins
declare `model: inherit`, which on an endpoint that is not Anthropic resolves to an Anthropic id and
is refused with a `401 ... model sent to the API`. A project definition in `.claude/agents` that
names a model wins instead, which is why `_FORCE` is withheld the moment one does; the Subagents
tab's **Models** view lists every type with the model it will run on, edits that one field, and
writes the definition that overrides a built-in the user chooses to replace.

Codex app-server can stream subagent threads on the same connection as their parent. The adapter
uses the owning thread ID for turn status, transcript items, and token usage. Activity about a
subagent belongs in the parent transcript when Codex emits the item on the parent thread.

Context reduction differs the same way. Most engines take an app-requested `compact()` at an idle
boundary between turns. Claude's CLI instead reduces context from inside the turn that needs it, so
its adapter exposes `setAutoCompactionWindow(tokens)`: the app hands over the token window that the
auto-compaction setting resolves to and the engine decides when to use it. An adapter that offers
that method is never sent compaction requests, and `undefined` restores the engine's own default.

Harness-native slash commands (`src/shared/harness-commands.ts`, `capabilities.slashCommands`):
an adapter whose engine can list what it answers publishes it through `reportHarnessCommands`
(`src/main/harness/commands.ts`) as `SessionMeta.harnessCommands` (names and aliases, for the goal
driver) and `harnessCommandList` (described rows for the composer). Claude reports
`supportedCommands()` on init and `commands_changed`; Pi answers `get_commands` (extension commands,
prompt templates, `skill:<name>`) at start and after each settled turn, minus the app's own bridge
commands; an ACP agent pushes `available_commands_update`. All of those run a command sent as
`/name args` prompt text. Codex has no slash commands outside its TUI — app-server and exec give
`/name` to the model as text — so both Codex adapters list skills instead (`skills/list`, re-listed
on `skills/changed`; exec asks a one-shot app-server) and `src/main/harness/codex-skills.ts`
rewrites a picked `/skill args` to Codex's `$skill args`, app-server also attaching the `skill` input
item. Cursor's SDK exposes no listing (`typed`), and the native loop has no commands (`none`). The
`/` popover leads with the harness's commands on a bare `/` and with the app's once a name is typed
(so `/m` + Tab stays `/model`); a harness command whose name an app command takes stays
reachable as `//name`, which the composer sends as `/name`. `harnessCommandList` survives a restart
as the last list seen (it only offers names), and a session that has not started yet borrows the
latest list from a same-harness session in the same project. Harnesses that cannot list commands say
so in the popover instead of looking empty; the list is kept off remote frames.

The app-owned `/usage` opens the right-hand Usage tab without sending a prompt. An advertised
harness command of the same name still runs via `//usage`. **Subscription limits** appear near the
top, before session token and context metrics and separate from provider links.
`subscriptions:*` actions are desktop-owner-only. The panel tries the Codex read once per visit when
it has a ChatGPT sign-in hint, or in a Codex session with an available runtime and no API-key hint.
The app-server preflight verifies the saved login before requesting any rate-limit windows, so a
stale sign-in hint doesn’t hide a newly connected account. That short-lived stdio process never
starts a thread or turn. It uses isolated app-server state, no ambient auth or endpoint overrides,
and disabled Remote Control. Both Codex modes share that account read.

Claude’s `rate_limit_event` can report subscription windows during a normal turn. The running
adapter keeps only recent observations for its own session; `subscriptions:claudeObserved` reads
those in memory. No cold-start quota read, normalized session event, transcript entry, or broadcast
is needed. The panel labels the values as last reported and clears them on expiry. Vendor actions
open fixed usage pages or the interactive Antigravity CLI, where the user types `/usage`. Opening
Usage never submits a prompt, polls a provider, runs Antigravity headlessly, or exposes account
windows to a remote client.

`/goal` has a per-session driver (`src/shared/goal-driver.ts`): the harness reports the slash
commands it accepts (above), and when
that list — or, before the harness has started, a `goal` skill on disk — names `goal`, the composer
forwards `/goal …` to the harness and the app sets no goal of its own. Every other session keeps the
app's goal engine. Settings → Goal defaults (`preferHarness`) forces the app driver everywhere.
App-driven kickoff and check-in prompts keep the verbatim objective in `<goal>` and host guidance in
`<execution_instructions>`. Check-ins prioritize execution rather than repeated review; the completion
audit is requested only once the goal is achieved and verified.

## Layering rules

Layering is enforced by convention and by `tsconfig` project boundaries:

- `src/shared` — types, IPC contract, harness metadata, diff parser. **No runtime deps, no Electron imports**; importable from every process.
- `src/main` — all privileged work. `harness/` holds the adapters, `models/` holds provider clients, and `util/` has no Electron imports so adapters stay unit-testable in Node. `handlers.ts` is the Electron-free IPC handler registry and `ipc.ts` binds it to Electron.
- `src/preload` — the only bridge. Shared transport calls go through `window.harness` (`src/shared/ipc.ts`). Keep computer awake has a separate desktop-only preload binding and bypasses the shared handler registry.
- `src/renderer` — React 19 + zustand. **Never touches Node or Electron directly.** `terminal/host.ts` keeps xterm.js instances alive outside React.
- `src/web` — the browser shell. It may import `src/renderer/src`, `src/shared` and `relay/src/web-client.ts`; it must **never** import `src/main`, Electron or `terminal/host` (xterm). It binds its own `window.harness` before any renderer module loads (`install-transport.ts`).

## Key invariants

- Adapters implement `HarnessAdapter` (`src/main/harness/types.ts`) and receive a `HarnessContext`. Adapters must not import Electron.
- Project instructions are read once per harness. `AGENTS.md`, `CLAUDE.md` and `.vocs-code/INSTRUCTIONS.md` are the app's instruction files (`src/main/harness/project-instructions.ts`); an engine that discovers one itself keeps it, and the adapter adds only what that engine does not read. The Claude adapter, whose CLI reads `CLAUDE.md` alone, appends `AGENTS.md` (only where the directory has no Claude document) and `.vocs-code/INSTRUCTIONS.md` to its system prompt, so no file is ever handed over twice.
- The app's own instruction layer is user-scoped and additive (`src/main/app-instructions.ts`, one file per scope under `<userData>/instructions/`): `global.md` is added to every session and a harness family's file (`pi.md`, `claude.md`, `codex.md`, …) after it, never instead of it. It is *not* a harness's global file — `APPEND_SYSTEM.md`, `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` stay untouched and keep applying through their own engine, and this layer can only add to the engine's prompt, never override it. Delivery follows the capability: the three harnesses with `systemPrompt: true` (pi, claude, native) get it through `sessionAppendPrompt`, and the rest through `SessionManager.withSessionPreamble` on their first message (`pendingAppInstructions`), because their engines own the prompt.
- Split view: panes are views, not sessions. `store.layout` names a session per pane; transcripts, drafts, streaming and the agent process stay keyed by session, so a session on screen twice, or a pane that starts a process, cannot exist. `activeId` is always the active pane's session (a store subscription enforces it), which is how the global panels — Changes, Files, Git, Goal, Usage, Terminal — follow the active pane without knowing panes exist. Window-wide keys (Ctrl+F, terminal-to-composer inserts, composer focus) act on the active pane only. A split is remembered in the renderer's `localStorage`; a single pane leaves nothing behind, so the one-pane boot is unchanged.
- File previews extend left from the Files panel, over the conversation without reflowing the split. Transcript mentions, Files rows, and Markdown links use `store.revealFile` to open the same transient `layout.filePreview` target, which is never persisted and closes when its session leaves the split. Text opens in a lazy-loaded CodeMirror editor, with syntax highlighting selected from the filename and a plain text fallback; Markdown has a rendered toggle. On desktop, explicit Save compares the file's current bytes to the editor's baseline before writing through the session-scoped `fs:writeText` handler. Images, binary, and truncated previews aren't editable. Folders open in the Files browser; paths outside the session folder are only revealed in the system file manager (`file-open.ts`), never previewed or edited.
- A coloured transcript link always opens something. The transcript distinguishes the browser, in-app GitHub PRs, text/file previews, image-file previews, inline image lightboxes, folders, and the system file manager by their destination. Capability and session checks determine the action, not a model-supplied style attribute. Markdown links render as `http(s)` links, as `data-file` references (`file-refs.ts` reads `file://`, percent-encoded, Codex `/G:/…:12` and `#L10-L20` targets), or as plain text when nothing here can open the target.
- The terminal lives in the main process; the renderer re-attaches to snapshots and never owns PTY lifetime.
- Local images in assistant Markdown resolve against that session's checkout (`cwd`, not the main project root or renderer URL). Sanitized HTML carries inert references; the desktop loads bounded image bytes through the existing session-scoped `fs:readImage` handler, which also rejects symlink escapes. Never loosen the Markdown URI allowlist or CSP to expose filesystem paths. Missing, oversized and denied images show an unavailable caption; web Markdown continues to omit images.
- A fenced `mermaid` block is drawn as a diagram wherever Markdown installs its handlers (transcript, file preview, Knowledge, PR and issue bodies, Skills). `renderMarkdown` still returns a plain code block: Mermaid needs a live document and is asynchronous, so `mermaid-diagrams.ts` watches each root and puts the SVG in front of the source, which stays in the DOM for Copy and the Code toggle. A streaming message is drawn once it finishes; a diagram that does not parse stays a code block with a note. Mermaid runs with `securityLevel: 'strict'` and its SVG is sanitized again before insertion; the renderer's CSP is unchanged, so never loosen either to make a diagram work. Colors come from the active palette (`variantFor`) plus the analytics `CHART_SERIES` where color is the data, and a scheme or palette change redraws. Mermaid measures labels in `<body>`, so `.codeblock-diagram` resets the text rules it would otherwise inherit from the surrounding Markdown; without that, labels clip. The library is a dynamic import (its own chunks, loaded on the first diagram) and a `devDependency` on purpose: Vite bundles it into the renderer, and listing it under `dependencies` would also pack its unused `node_modules` tree into the app.
- Every process the app starts is tracked for the Processes panel without the spawning code knowing about it. `SessionManager` wraps each adapter in `ownedAdapter`, so a ChildProcess created during any adapter call (an SDK's CLI, MCP servers, tool shells) is claimed for that session through Node's `child_process` diagnostics channel; terminals come from `TerminalManager.activity()`; descendants inherit the owner. An app-wide process that a session's call may start lazily must be spawned under `withProcessOwner({ label })` (as the shared GitNexus server and Vox Bot are), or it is attributed to whichever session asked first. On Windows each session's processes also join a per-session Job Object (no limits, breakaway allowed, never kills), so a process started through a launcher that exits at once (`Start-Process` from a tool shell) is still listed under its session, flagged detached. Processes are named by PID *and* creation time everywhere; ending one re-checks a fresh sample, and the panel is desktop-only (not a remote channel).
- API keys live only in the OS keychain via `src/main/secrets.ts` (`safeStorage`) — never in settings, logs, transcripts, or the repo. Without OS encryption, API keys fall back to obfuscated storage with a warning, but the remote-access identity and enrollment secrets (`remote-host`, `remote-enroll`) stay in memory for that run only: remote access must be paired again after a restart.
- Dangerous commands (`rm -rf`, force-push, `sudo`, pipe-to-shell, …) and any write outside the workspace always prompt below Full access, even after "Allow for session". Logic lives in `src/main/harness/permissions.ts`; the pi side of the same rules lives in `resources/pi/subagent-gate.ts`, which both the parent approvals extension and every subagent child decide through.
- Sessions must resume after restart for every harness; keep that path working when touching persistence.
- **Keep computer awake** is an opt-in in the composer’s run controls for ordinary, unarchived sessions. Only the desktop owner window’s main frame can read or change it. The host remembers the choice in memory until opt-out, archive, removal, or app quit, never in `sessions.json` or remote metadata. An already opted-in session’s active work counts even if the turn came from an authorized remote client or controller; neither they nor agents get a power control. One app-wide Electron `prevent-app-suspension` blocker covers starting, running and awaiting sessions. It releases when no opted-in session is active, and quit prevents reacquisition. This prevents idle sleep, not display sleep or an explicit system sleep.
- A session forked from one in an app-managed worktree gets a worktree and branch of its own, branched from the source checkout's HEAD; a fork never shares the source's directory, so archiving the source with its worktree cannot delete the fork's. A provider resume id belongs to the directory it ran in, so a same-harness fork that moved is handed the conversation as text instead (`pendingForkContext`).
- Dictation never hands the renderer a key or a model: the renderer records and encodes a 16 kHz WAV, and main transcribes it with the engine in settings (`dictation:transcribe`, desktop only, not a remote channel). The local engine runs only what it downloaded from the pinned whisper.cpp release (`WHISPER_RELEASE`, `WHISPER_BUILDS`, `LOCAL_MODELS` in `shared/dictation.ts`), and a file gets its final name only after its size and sha256 match; bumping the release means re-pinning every asset's size and digest. Its server holds GPU memory only while in use — the idle timeout, a switch to the cloud engine and quit all stop it.
- A session's usage counts only the money it spent itself. Turn rows are the itemized ledger and `SessionMeta.usage` is the counter over it; a fork carries the conversation, never the ledger.

## Sidebar PR labels

A worktree session's latest mentioned GitHub PR (including a repeat mention) owns its
sidebar label. The sidebar checks it with one repo-qualified `gh pr view`; an unavailable
lookup never substitutes an older PR or wipes the existing label. Sessions without a PR
link use branch evidence; a push alone is not evidence of a PR. `/merge` still considers
all session refs, and the Git panel refreshes independently.

A parked PR is checked again after two minutes even if the last check was unchanged or
unavailable. Only the current refresh for the same session, cwd and worktree branch may
publish or rearm a check, and busy adapters, pending turns and approvals block publication.

## Adding a harness

Touch all of these: add an adapter in `src/main/harness/<id>.ts`, register the case in
`src/main/harness/registry.ts`, add the id to `HarnessId` in `src/shared/types.ts`, add its
descriptor/capabilities in `src/shared/harness-meta.ts`, and wire detection/install/doctor in
`src/main/runtime.ts`. Permission modes must map through the shared model (see the table below).

Antigravity and the generic ACP choice share one adapter. Antigravity uses the CLI's strict tool
policy and sets the vendor session mode explicitly. Plan uses `plan` and denies mutations through
the ACP callback. Every other mode uses `default`, so each tool call reaches the ACP client policy
and Ask, Accept edits, Auto and Full access are enforced there. Antigravity only ever receives
one-time grants (`allow_once`): its "always" options would persist into the CLI's own settings and
outlive the app's mode. Google permits auto-approval in a session a person drives; what consumer
sign-in rules out is automated prompting (see below). The app keeps the
ACP session identifier for resume and receives context usage through `usage_update`.
The account route only accepts human-driven turns. The app goal loop and external controllers
cannot dispatch Antigravity prompts. [Google ACP guidance](https://antigravity.google/docs/ide/extensions/acp/) · [Interactive use and quota](https://github.com/google-antigravity/antigravity-cli/issues/1493#issuecomment-6814901159)

## Permission tiers

Vocs Code owns the meaning of its five tiers; every harness is driven to match them. The contract
(✅ runs, ❓ asks, ⛔ denied):

| Action | Plan | Ask | Accept edits | Auto | Full access |
| --- | --- | --- | --- | --- | --- |
| Read, search, web read | ✅ | ✅ | ✅ | ✅ | ✅ |
| Edits inside the project | ⛔ | ❓ | ✅ | ✅ | ✅ |
| Shell, ordinary | ⛔ | ❓ | ❓ | ✅ | ✅ |
| Shell, dangerous (`isDangerousCommand`) | ⛔ | ❓ | ❓ | ❓ | ✅ |
| Anything outside the project (real path, links followed) | ⛔ | ❓ | ❓ | ❓ | ✅ |
| Third-party MCP tools | ⛔ | ❓ | ❓ | ✅ | ✅ |
| Vocs Code's own read-only tools (`BUILTIN_READ_ONLY_TOOLS`) | ✅ | ✅ | ✅ | ✅ | ✅ |

- **The tier wins over vendor settings.** An allow rule in a vendor's own settings cannot skip a
  tier, and "Allow for session" is kept by the app: keyed per tool name, never covering a dangerous
  command or anything outside the project, cleared on every tier change, and never handed to the
  vendor as an "always" or "for session" rule.
- **Vocs Code's own tools.** `src/shared/builtin-tools.ts` lists the read-only tools of the servers
  the app ships (vocs-memory, GitNexus, CUA). Trust keys on the server's app-set provenance or its
  reserved built-in id, never on a name or annotation a server supplies. A tool not on the list
  follows the tier. Add a new built-in server there and every harness picks it up.
- **One decision function.** `gateAction` and `requiresPathApproval` in
  `src/main/harness/permissions.ts`; Pi's extension runs inside Pi and keeps pinned mirrors in
  `resources/pi/`.
- **Only offered tiers run.** A harness only ever runs a tier it offers
  (`capabilities.permissionModes`). The main process refuses an explicit choice it does not offer —
  on create, on a mode switch and from remote control — and gives an inherited one (saved defaults,
  a cross-harness fork, a session saved before this rule) the closest stricter tier it does offer,
  never a looser one (`closestPermissionMode` in `src/shared/harness-meta.ts`). Where a harness can
  only approximate a tier, `capabilities.permissionModeNotes` says how, beside the tier in the picker.

How each harness is driven (✓ exact, ≈ closest match, — not offered):

| Harness | Plan | Ask | Accept edits | Auto | Full access |
| --- | --- | --- | --- | --- | --- |
| Claude | ✓ CLI `plan` + app gate | ✓ app gate on every call (`PreToolUse`, so settings allow rules cannot skip it) | ✓ | ✓ app gate | ✓ app gate allows everything; the CLI stays in `default`, so switching is live |
| Codex app-server | ✓ read-only sandbox, every request declined | ✓ `untrusted` + app gate | ✓ | ✓ `untrusted` + app gate, workspace-write sandbox with network underneath | ✓ `never` + danger-full-access |
| Codex exec | ✓ read-only sandbox | — | — | ≈ workspace-write sandbox; cannot ask | ✓ danger-full-access |
| Cursor | ✓ `plan` + read-only tool allowlist | — | — | ≈ Cursor sandbox; cannot ask | ✓ sandbox off |
| Pi | ✓ extension gate | ✓ | ✓ | ✓ | ✓ |
| Native | ✓ mutating tools hidden | ✓ | ✓ | ✓ | ✓ |
| Antigravity | ✓ vendor `plan` + client policy | ✓ client policy, one-time grants | ✓ | ✓ | ✓ |
| Generic ACP | ✓ client policy | ≈ the app only sees calls the agent asks about | ≈ | ≈ | ✓ one-time grants |

**Mission mode is the one scoped exception to "the user answers every ask".** A Lead always runs
Plan; the Mission coordination tools (`BUILTIN_MISSION_TOOLS`, trusted by app-set provenance only)
run there because they never touch the workspace. A Builder's asks go to its Lead first, and the
Lead may answer the ones that stay inside the mission's folders, dangerous-but-confined commands
included. Every always-user class still reaches the user, with the Lead's recommendation attached
and never as a Lead approval: real paths outside every mission root, any push or publish, elevation,
downloads piped into a shell (`MISSION_USER_COMMAND_PATTERNS`, asked in every tier for a Builder,
Full included, "Allow for session" ignored), MCP tools the app cannot vouch for, secrets, and
anything the classifier cannot read (`src/main/mission-mode/approvals.ts`, fail closed). See
[Mission mode](#mission-mode).

Known gaps: under ACP the permission request does not name the MCP tool, so Plan cannot tell
Vocs Code's read-only tools from others and rejects both. Cursor and Codex exec have no approval
channel, so their Auto is the vendor sandbox, where a dangerous command that stays inside the
sandbox runs without asking.

## Mission mode

[User guide](MISSION-MODE.md). One Lead session plans and coordinates; up to three Builder sessions
implement. Both are ordinary sessions with a host-owned `SessionMeta.mission` identity, so every
harness event, transcript, approval and usage row is the normal one; Mission mode adds no event type.

- **Transport.** The Mission tools reach every supported harness the same way: the reserved built-in
  `vocs-mission`, a stdio client (`resources/mcp/vocs-mission.mjs`) that forwards to a loopback
  gateway (`src/main/mission-mode/gateway.ts`) with a per-session token bound to the mission and the
  role. The gateway re-reads the session's identity on every call and lists and accepts only that
  role's tools; tokens end with the session's runtime, the mission or the app. Claude relays it in
  process, Pi on its ephemeral channel, Codex inline, native and ACP over stdio.
- **Roles per harness** (`missionSupport`): Claude, Codex app-server, Pi and native can lead, build
  and review; ACP agents can build; Codex exec, Cursor and Antigravity cannot take part (no MCP calls,
  no injected MCP or approvals, and direct user prompts only, respectively).
- **Rules over instructions.** The role prompt (built in, plus `lead.md`/`builder.md`, then a fixed
  recap) is appended after every other layer, so Mission rules win over project instructions. Mission
  sessions lose their harness's own subagent delegation and cannot run a goal loop.
- **Delivery.** Tools never block a turn. Lead↔Builder messages wait in a durable inbox in the
  mission record (`<sessionDir(lead)>/mission.json`) and arrive as one host message (`origin:
  'mission'`, no user-input receipt) at the target's next idle boundary, never by steering.
- **Git.** The Lead owns `mission/<slug>`; a Builder shares its worktree or gets `mission/<slug>-b<n>`
  from the Lead branch, merges the Lead branch itself and lands with an app-run fast-forward, one at a
  time per mission. Cleanup unlinks junctions before `git worktree remove --force` and keeps any branch
  that is neither merged nor pushed. Finishing pushes the Lead branch once (never `--force`) and opens a
  PR with the report as its body; the app never merges.
- **Restart.** A running mission becomes `interrupted` and nothing is dispatched until the user
  resumes it. A merged or closed PR ends the mission and frees its worktrees.
- **Assignments.** Every mission has an Assignment ([ASSIGNMENTS.md](ASSIGNMENTS.md)). `MissionService`
  reports its start and every saved record change through `MissionAssignmentPort` and never waits on
  it: a failed Assignment write cannot fail a mission, and the mission's next report (every restart
  reports each mission again) repairs it. The Assignment outlives the Lead session and its
  `mission.json`. The durable state is single-writer by design: a `rev` per saved change, a stable
  mission id as the dedup key, and an append-only audit log. Leases, fencing and outbox machinery from
  the retired Mission feature stay out until several devices or runners can write.
- **Repository checks.** When the repository has `.github/vocs-code-policy.json` at the mission's
  start commit, `finish_mission` publishes only after the app's own run of its required checks passes
  on the exact candidate commit (`run_checks` runs them on demand). Commands come from that pinned
  policy only, never from a model; they run with a scrubbed environment, and the run is discarded if
  the commit or a tracked file changes under it. This is the one place the app executes commands on a
  Lead's request, which is why the Lead in Plan may trigger it.
- **Reviewer (Issue→PR).** A third role, `reviewer`: started by the app, locked to Plan in
  `SessionManager` like the Lead, reached through the same gateway with its own two tools. Its inbox
  is keyed `reviewer` (Builder ids are `b<n>`), and its verdict is the only thing that moves an Issue→PR
  candidate on to the checks; approval is bound to the reviewed commit.

## Security notes


- API keys are encrypted with Electron `safeStorage` and never leave the machine except to the provider you configured.
- The renderer runs sandboxed with context isolation; all privileged work happens in the main process behind a typed IPC contract.
- ACP read requests intentionally allow the agent's `readTextFile` callback to open absolute paths, matching the read policy of the other harnesses; approvals gate writes and commands, not reads. Use ACP with an agent you trust if the machine contains sensitive files outside the project.
- "Full access" disables permission prompts and sandboxing, not genuine clarification questions. Use it only in disposable environments.

## Usage analytics

`userData/analytics.json` feeds the Analytics view. The main-process `AnalyticsStore` (`src/main/analytics.ts`) turns every cumulative usage report into a delta against the session's last totals and adds it to a UTC day bucket, attributing it to the harness, model and project active at that moment (`UsageDay.by`, which also remembers the session ids, per-tool counts and per-file change counts of the day). Session snapshots and the all-time per-tool and per-file maps survive session deletion, so history never shrinks. Model slices are keyed `provider/model` and named from that key wherever they are read, so a slice recorded under an older bare label — or with no provider at all, which keys it `/model` — reads the same as everything else and no stored label can drift from the key beside it.

A session counts only what it spent itself, and the transcript is the ledger it is checked against. `fork()` copies its source's turn rows for context but rewrites them as `{ costUsd: 0, carried: true }` and starts the new session at `emptyUsage()`, so one session's dollars are never on two sessions and summed twice by the dashboard. History written before that rule is corrected once on boot: `reconcileForkInheritance` (`src/main/index.ts`) reads each transcript, splits the recorded totals against the rows at or after `createdAt` — the cut is safe because `fork()` is the only path that writes another session's rows and it stamps a fresh `createdAt` — zeroes the carried rows and takes the inherited part back off `meta.usage`, the session snapshot, `recorded[id]` and the day slices that carried it. It **lowers only**: a total that trails its own rows (a provider counter reset) is left alone rather than raised. The sweep is gated by `AnalyticsFile.version` 2 → 3, and the version is written only when the whole pass succeeds, so an interrupted run retries next boot.

The dashboard (`src/renderer/src/components/analytics/`) asks for one range at a time and scopes every tab to it. All-time views come from the session records; bounded ranges (7, 30, 90 days) come from the day slices through the shared `src/shared/usage-rollup.ts`, and the summary also carries the preceding window so tiles can show period-over-period change. Days recorded before slices existed are reconstructed once on load from the sessions last active that day, in proportion to their lifetime usage (per-tool and per-file counts are shared out from the all-time maps by call volume); those days are flagged `estimated` and the dashboard says so. A legacy day with no matching session keeps its usage in the totals only and is labelled "unattributed" until it ages out of the bounded ranges. Series colours come from `CHART_SERIES` in `src/shared/themes.ts`, a categorical palette validated for colour-vision separation on every theme surface (the theme hues themselves are UI accents and fail those checks); single-series charts use the theme accent.

### User-entered input tokens

Tokens → **User input (est.)** measures ordinary-session message text before file instructions,
app instructions, knowledge or fork context are appended. It counts typed/pasted text once per
submission (including queued, steering and edited/resubmitted messages), using a rough estimate of
one token per four Unicode code points, rounded up per message. It is not a model tokenizer or a
billing measurement; language and code affect accuracy. Images, attached files, goal configuration,
generated goal/subagent prompts and per-subagent panel steering are not measured.
 Existing **Input** remains the provider's uncached input counter; cache tokens are
reported separately.

The host stamps an owner/session id, submission id, timestamp and estimate on the transcript item.
`AnalyticsStore` persists the receipt ids atomically with UTC day counters. Replaying a receipt or
copying it into a fork never counts it twice; an explicit edit/resend gets a new receipt. Receipt-only
recovery and strict analytics flushing before a transcript rewind, clear or deletion protect earlier
submission counts even while startup replay is still pending. After startup,
transcripts are checked asynchronously for receipts whose analytics write was lost; this scan
cannot use session timestamps as a watermark because the transcript may outlive an unflushed index.
Legacy unmarked messages are not guessed to be human-authored: tracking starts with this update.
The metric is summed from day buckets for every date range, including all recorded days for all time
(regardless of chart sampling limits), and never enters `UsageTotals`, `totalTokens`, prices, cache
rates or provider-token mix charts.

## Known limitations

- Computer use ships as a built-in MCP server (Cua Driver), on by default once the driver binary is found. Phase 1 core plus a read-only Desktop preview tab are live (`src/main/mcp/cua.ts`, `cua-preview.ts`, `renderer/.../CuaCard.tsx`, `DesktopTab.tsx`); in-transcript screenshots of driver actions, a guidance skill, a preview window picker, and one shared app-owned runtime are not yet shipped (docs/CUA-COMPUTER-USE.md).
- Codex exec (SDK) cannot ask for approval; prefer the app-server harness for interactive work.
- The Cursor harness cannot ask for approval either; safety comes from Cursor's sandbox (Auto) and Plan mode. A `.cursor/hooks.json` approval bridge is a possible follow-up.
- Cursor usage is billed to the user's Cursor plan, so the analytics show tokens but no dollar cost for that harness.
- Custom Codex model providers are passed as thread config overrides and were not verified against a live OpenAI-compatible endpoint.
- ACP agents expose models only after the session starts; pick the model from the header once the agent is up.
- The terminal tab's directory tracking relies on the shell announcing its cwd (OSC 7, or OSC 9;9 as Windows Terminal profiles do); shells without such a prompt hook show the directory they started in.
- The Subagents panel covers pi and Claude runs; `subagentSupport` in `src/shared/subagents.ts` is the one answer for what each harness offers. Claude's per-call dollars are estimated from the shared pricing table (its SDK reports tokens, not cost), and its SDK can interrupt a turn but not one child, so the panel offers it no per-run stop/steer and no Agents view — that view edits `.pi/agents`, which a Claude session does not run with. Its **Models** view instead lists the agent types with the model each will run on, and edits the model of a definition the project already has; it never writes one, because a definition named after a built-in replaces that built-in rather than adjusting it.

### Vocs account and Hub catalog

`main/vocs-account.ts` owns an explicit account flow independently of harnesses. Its realm is
production (`auth.vocs.io` issuer, `mcp.vocs.io` catalog) unless main is launched with
`VOCS_CODE_ACCOUNT_REALM=staging`; the renderer never chooses an issuer or catalog, and a
catalog that names the other realm is rejected.
It configures the native OAuth controller with a static public client and fixed loopback callback,
keeps five-minute access tokens only in main-process memory, and validates the exact Hub catalog
contract before returning descriptive state (a connection's `accountScopes` may be any
duplicate-free subset of `models:read`, `speech:write`, `audio:read` that includes `models:read`). Each cancellation/sign-out/expiry invalidates its
generation and clears catalog data; refreshing never treats stale metadata as authorization.

**Kept sign-in.** A realm offers "Keep me signed in on this computer" when its config has a
`deviceClientId`; both production and staging set `VOCS_DEVICE_CLIENT_ID` in `VOCS_REALMS`
(`main/vocs-account-config.ts`) — production requires `NATIVE_DEVICE_GRANTS_ENABLED` on
`auth.vocs.io` to enroll devices. Where it is offered the box is on by
default and signs in with `vocs-code-device` and a platform-only `device_name`; off or unoffered
it is the temporary `vocs-code` flow. Without a real keychain (including Linux
`basic_text`/`unknown`) the device is still enrolled (owner decision 10), its refresh token stays in
memory and rotates there for this run, and the device is revoked when the app quits; the UI says
the sign-in ends when Vocs Code closes. An `enc:` record the weak backend cannot decrypt (keyring
not up yet) is left on disk untouched. The device's rotating refresh token is the
only thing kept, in `SecretStore` under `vocs-account:<realm>` as
`{v:1,issuer,clientId,resource,deviceId,refreshToken,deviceExpiresAt}`. Those ids are
`keychainOnly`: read back only as `enc:` (a planted plain or `b64:` value is removed at load) and
never reachable as a provider id (`secrets:*`, `providers:save`/`providers:delete`, and every
provider-keyed secret getter, refuse `vocs-account:*`, `remote-host`, `remote-enroll`). On load the record must match the pinned realm
exactly; it never chooses where a token is sent, and anything else is removed unused. The OAuth
controller strips refresh and device fields before the MCP SDK parses a token response, so the
SDK's own refresh logic never sees a refresh token, and it never re-sends a consumed authorization
code, so the issuer's first answer (e.g. `fresh_sign_in_required`) is the one shown. A device
exchange cancelled while it answers (or after it answered, before the grant was handed over) still
has its grant revoked; its body is read bounded to 64 KB. Startup restore runs after the
window opens; restore, Retry and Refresh share one flight per session, so concurrent clicks send
one refresh grant. The rotated token is written to the vault before the new access token is used;
a failed write keeps it in memory, says so, and revokes the device when the app quits (bounded,
2 s), as for a machine without a keychain. A Hub 401 renews once before the sign-in is shown connected. `invalid_grant`, or any unknown
outcome after the request may have been sent, ends the sign-in and clears the vault (a replayed
token revokes the device server-side). Rolling the server flag back makes refresh answer
`invalid_request`, which likewise ends the device on the desktop. A failure before sending
(offline, DNS, refused, TLS) or `temporarily_unavailable` (429 rate limit, 503 storage) keeps the
vault and shows `offline` with Retry. Sign-out clears the vault first, then revokes the refresh
token; a rotation that answers after sign-out is revoked, never stored. Quitting keeps the vault.

The `vocsAccount:*` requests accept no URLs, credentials or arbitrary configuration; sign-in
takes only `{ persist: boolean }` and the three Hub requests (`hubConnect`, `hubCancel`,
`hubDisconnect`) only `{ connectionId }` from the known catalog ids. Both the transport-agnostic
registry and Electron owner-main-frame boundary reject remote/agent callers. Main owns expiry and
request cancellation; renderer revisions/generations prevent stale UI results. Registry shutdown
disposes the broker (memory only, plus the bounded revokes above). Signing in alone does not
mutate MCP configuration, grant tool access or require login for local editing; live desktop
acceptance is documented in `ACCOUNT-STAGING-TEST.md`.

**Hub connections.** A catalog connection becomes usable by agents only through an explicit
Connect (`main/vocs-hub.ts`, details in [MCP.md](MCP.md#vocs-mcp-hub-connections-app-owned-vocs-openrouter)):
a separate OAuth grant from the Hub itself (`mcp.vocs.io`, dynamic public client, the
catalog's scopes), whose rotating refresh token lives only in the keychain under
`vocs-hub:<realm>:<connection>` (`keychainOnly`, reserved like `vocs-account:*`) and whose
15-minute access tokens stay in memory. While connected, new sessions of every `inject`/`client`
harness get the app-owned `vocs-openrouter` server, a loopback MCP proxy with an app-minted
bearer that forwards POSTs to the exact Hub resource with the real token; no harness sees the
Hub token. The account broker hands Connect only the connection and account id it verified, and
ends Hub connections on sign-out, on a catalog naming another account, and when a connection
leaves the catalog (revoked at the Hub, best effort). A connection outlives a temporary sign-in
by design: temporary sign-ins last five minutes, the Hub grant 30 days. A refresh answered
`invalid_grant` (revoked on the Hub dashboard) clears it locally.
