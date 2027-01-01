# Architecture & Harness Reference

## Layering rules

Layering is enforced by `scripts/check-imports.mjs`.

## Harness matrix

Each harness's capabilities are declared in `src/shared/harness-meta.ts`; the adapters are in `src/main/harness/`. Why they differ where they do:

- **Transcript.** Each adapter translates its native protocol into the same `SessionEvent` stream. Live and reopened transcripts render from normalized events, not the harness's protocol.
- **Pi Steer** interrupts the active run and admits the directive as a fresh prompt. This is intentional: Pi's native steering waits for a whole tool batch, and Pi 0.85.1 can consume queued input under an already-aborted signal.
- **Pi MCP cancellation.** Remote cancellation is advisory, not proof that a remote mutation or its side effects stopped.
- **Pi search tools.** `rg`, `glob` and `ls` are extension tools, which is what makes them active by default while still honouring `--tools`, `--exclude-tools` and `--no-tools`; a `--tools` allowlist could not express that default because it also filters MCP and subagent tools.
- **Claude subagents** need `CLAUDE_CODE_SUBAGENT_MODEL` and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` together: Claude Code's built-ins declare `model: inherit`, which on an endpoint that is not Anthropic resolves to an Anthropic id and is refused with a `401`. A project definition in `.claude/agents` that names a model wins instead, which is why `_FORCE` is withheld the moment one does.
- **Antigravity** only ever receives one-time grants: its "always" options would persist into the CLI's own settings and outlive the app's mode. Google permits auto-approval in a session a person drives; what consumer sign-in rules out is automated prompting, so the app goal loop and external controllers cannot dispatch Antigravity prompts. The same holds for a bot whose conversation runs on Antigravity: no update, check-in or reminder wakes it. The app notifies you of its jobs' news instead, and the bot gets that with your next message. [Google ACP guidance](https://antigravity.google/docs/ide/extensions/acp/) · [Interactive use and quota](https://github.com/google-antigravity/antigravity-cli/issues/1493#issuecomment-6814901159)
- **Vocs Harness** (`vh`) runs what its own mode permits without asking, so a tier is enforced twice: `session/set_mode` sends the matching vh mode at start and on every change, and the client policy answers whatever vh still asks. If a mode change isn't confirmed, vh is stopped, and so it is when the tier gets stricter while an allowed call hasn't started, because vh wouldn't check that call again. For file tools, vh omits its lasting options only for protected files, the user's own `ask` rules and hooks that ask, which the adapter reads as "always prompt" below Full access. A shell request names just the first problem vh found, so Auto approves one only when the rules vh proposes show nothing else is in it (`isPlainVocsHarnessCommand`); anything unrecognised prompts. The tier can't override `allow` rules or hooks in the user's own vh settings, or `permissionMode: acceptEdits` in a trusted agent file, which lets that subagent edit under Ask and Edits: ACP has no way to turn them off, and the tier notes say so. Plan review is always declined after showing the plan, because approving it would take vh out of plan mode while the session still says Plan.

## Key invariants

- The app's own instruction layer (`src/main/app-instructions.ts`) can only add to an engine's prompt, never override it. It is *not* a harness's global file: `APPEND_SYSTEM.md`, `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` stay untouched and keep applying through their own engine.
- Split view: panes are views, not sessions.
- Vocs Bots: who started a turn (you, your schedule, an update, a check-in) decides what a bot's tools may do. The app sets that when it delivers the turn; nothing the model says changes it. Whether a job is finished, landed or safe to clean up is read from sessions, Git and GitHub, never from the bot's word. A bot's sessions take one message at a time: the app holds what comes during a turn instead of handing it to the harness, so it always knows which turn has read what.
- An app-wide process that a session's call may start lazily must be spawned under `withProcessOwner({ label })`, or it is attributed to whichever session asked first.
- Never loosen the Markdown URI allowlist or the renderer's CSP, whether to expose filesystem paths or to make a Mermaid diagram work.
- Tokens → **User input (est.)** is not a model tokenizer or a billing measurement; language and code affect accuracy.
- Vocs account: without a real keychain a kept sign-in still enrolls the device (owner decision 10); its refresh token stays in memory for that run and the device is revoked when the app quits.
- A Hub connection outlives a temporary sign-in by design: temporary sign-ins last five minutes, the Hub grant 30 days.
- **Structured diagnostics (`logs/diagnostics.jsonl`) stay off SQLite:** rotated, redacted NDJSON writes asynchronously with bounded memory backpressure alongside `logs/main.log` and `logs/incidents.jsonl`, so diagnostics remain available even when SQLite is degraded or unavailable.
- **Shared SQLite worker:** `search.db`, `intelligence/memory.db`, and `analytics-executions` live on one shared Node `worker_threads` worker (`src/main/sqlite/`) with priority lanes, bounded restart backoff, fail-closed memory writes, graceful `available: false` search degradation, and a drained shutdown barrier — keeping synchronous `DatabaseSync` off Electron's UI thread.
- **Hybrid storage and >256 KB transcript blobs:** `transcript.jsonl` and `sessions.json` remain human-readable with persisted `.idx` sidecars and lazy idle/archive compaction; tool outputs strictly above 256 KiB are externalized to `sessions/<id>/blobs/<sha256>.txt` with bounded inline previews and lazy hydration. `sessions.json` refers to each session's slash-command lists, which `session-commands.json` holds once each; an older version still reads every session and gets the commands back when the harness starts. Routine session updates share one index write (at most 2 s late), while a caller that awaits the store resolves only once its data is on disk.
- **Single-writer `cwd` leases and worktree lifecycle:** Canonical realpath leases (`src/main/worktree-leases.ts`) allow concurrent Plan/read-only sessions while gating a second active writer on the same checkout unless explicitly overridden. Mutating Git operations serialize per canonical common `.git` dir (`withRepoGitMutex`), sessions run with isolated `<userData>/sessions/<id>/tmp` directories (`TMPDIR`/`TEMP`/`TMP`) cleaned via junction-safe `removeTree` + `diskFs`, failed worktree creations roll back cleanly, and the unified janitor (`src/main/worktree-lifecycle.ts`) auto-prunes only clean merged orphans past its grace window while leaving dirty/unmerged orphans untouched for Leftovers and preserving 30-day Git restore points on force-drop.

## Adding a harness

Add the id to `HarnessId` in `src/shared/harness-types.ts`, then follow the type errors: its descriptor in `HARNESS_BY_ID` (`src/shared/harness-meta.ts`) holds every fixed fact both processes read, its entry in `HARNESS_RUNTIME` (`src/main/harness/registry.ts`) holds the adapter from `src/main/harness/<id>.ts` and its model list, `availability` in `src/main/runtime.ts` finds its CLI and sign-in, and the renderer needs its card (`harness-cards.ts`) and logo (`HarnessLogo.tsx`). Setup steps and credentials that only one harness has stay in `src/main/harness-setup.ts` and `src/shared/setup-steps.ts`; no type error points there.

## Permission tiers

Vocs Code owns the meaning of its five tiers; every harness is driven to match them. The contract (✅ runs, ❓ asks, ⛔ denied):

| Action | Plan | Ask | Accept edits | Auto | Full access |
| --- | --- | --- | --- | --- | --- |
| Read, search, web read | ✅ | ✅ | ✅ | ✅ | ✅ |
| Edits inside the project | ⛔ | ❓ | ✅ | ✅ | ✅ |
| Shell, ordinary | ⛔ | ❓ | ❓ | ✅ | ✅ |
| Shell, dangerous (`isDangerousCommand`) | ⛔ | ❓ | ❓ | ❓ | ✅ |
| Anything outside the project (real path, links followed) | ⛔ | ❓ | ❓ | ❓ | ✅ |
| Third-party MCP tools | ⛔ | ❓ | ❓ | ✅ | ✅ |
| Vocs Code's own read-only tools (`BUILTIN_READ_ONLY_TOOLS`) | ✅ | ✅ | ✅ | ✅ | ✅ |

- **The tier wins over vendor settings.** An allow rule in a vendor's own settings cannot skip a tier, and "Allow for session" is kept by the app: keyed per tool name, never covering a dangerous command or anything outside the project, cleared on every tier change, and never handed to the vendor as an "always" or "for session" rule.
- **Vocs Code's own tools.** Trust keys on the server's app-set provenance or its reserved built-in id, never on a name or annotation a server supplies. A new built-in server goes in `src/shared/builtin-tools.ts`.
- **One decision function.** `gateAction` and `requiresPathApproval` in `src/main/harness/permissions.ts`; Pi's extension runs inside Pi and keeps pinned mirrors in `resources/pi/`.
- **Only offered tiers run.** The main process refuses an explicit choice a harness does not offer and gives an inherited one the closest stricter tier it does offer, never a looser one.

Known gap: under ACP the permission request does not name the MCP tool, so Plan cannot tell Vocs Code's read-only tools from others and rejects both.

The contract is held by `tests/permission-tiers.test.ts` and the per-harness `tests/*-permission-tiers.test.ts` suites.

## Security notes

- API keys never go into settings, logs or transcripts.
- ACP read requests intentionally allow the agent's `readTextFile` callback to open absolute paths, matching the read policy of the other harnesses; approvals gate writes and commands, not reads. Use ACP with an agent you trust if the machine contains sensitive files outside the project.
- "Full access" disables permission prompts and sandboxing, not genuine clarification questions. Use it only in disposable environments.

## Decisions and non-goals

- Mission mode was removed because it duplicated the vfeature Lead/Builder pattern with conflicting landing rules. Rejected alongside it: an app wake endpoint, an app tool to spawn builders, builders as sidebar sessions.
- Pull requests are deliberately not linked to sessions, models or spend, and there is no per-commit CI history.
- Pi has no in-app sign-in UI and no separate credential store.
- Old run and verification records are not migrated, and records are not signed.
- Builders count as full background work (owner's call). The strip cannot stop a Builder and shows no progress beyond running/stalled.
- Activity tray: no "mark all as seen"; no shortcut.
- Playbooks v1 excludes personas, telemetry, deploy/canary steps, a browser daemon and issue-based specs.
