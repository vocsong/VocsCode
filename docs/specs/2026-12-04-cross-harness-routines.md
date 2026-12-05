# Cross-harness routines

Status: draft for sign-off · 2026-12-04

PR 885 gave Pi a `schedule` tool, but its timers live inside the Pi process, so they only fire while
that process runs, and no other harness can use them. This moves routines into Vocs Code itself: the
main process owns, persists and fires them, and every MCP-capable harness (Pi and Claude first)
creates and manages them through one built-in `vocs-schedule` MCP server. A fire is an ordinary
turn delivered through the app's normal send path, labelled in the transcript, and controllable from
the session's right panel.

## Settled decisions

1. **App-owned scheduler, MCP tool.** The main process owns routines: persisted in userData, keyed
   by session, timed and fired by one scheduler. Harnesses reach it through a new built-in MCP server,
   `vocs-schedule`. It is a thin stdio client to a loopback gateway with a per-session capability
   token, the same pattern as `vocs-memory`. PR 885's Pi extension and `schedule` skill are retired;
   it never shipped in a release (no tag contains `5ee66f38`), so there is nothing to migrate.
2. **Own session only.** A routine fires into the session that created it. The capability pins the
   session, so a tool call cannot name another session. Deleting a session removes its routines.
   Archiving it removes them too, rather than parking them, so unarchiving never resumes a forgotten
   routine.
3. **Fire policy.**
   - Idle session: send now.
   - Busy session: send in `queue` mode. Each routine has at most one fire pending; a fire that comes
     due while one is still pending is skipped and recorded.
   - Stopped harness process: start the session and send.
   - Awaiting an approval, an active Goal, or any other state where the app refuses host-authored
     input: skip this fire and record why.
   - App closed when a fire was due: no catch-up. Recurring routines re-arm from now; an expired
     one-shot is dropped and recorded.
4. **UI.** A fire appears as a labelled user item, "Routine · <name>", not as something the user
   typed. The right panel gets a Routines tab that lists the session's routines with their next fire
   time and pause, resume and remove buttons. Sidebar rows show a clock badge for sessions that have
   an active (unpaused) routine.
5. **Claude native scheduling off.** Vocs Code Claude sessions disallow Claude Code's in-process
   timers (`CronCreate`, `CronList`, `CronDelete`, `ScheduleWakeup`), so `vocs-schedule` is the only
   scheduler in a session. Claude's cloud scheduling (`RemoteTrigger`, `/schedule`) is a different
   capability that runs off-device, and stays as it is.

Defaults (conventional, not separately asked):

- **Grammar** is kept from PR 885. Each routine takes exactly one of:
  - `every`: `<n>s|m|h`, from 1 minute to 24 hours;
  - `at`: `HH:MM`, daily at that local time on a 24-hour clock;
  - `in`: `<n>s|m|h`, a one-shot that is removed after it fires.
- **Limits.** `name` is 1–60 characters and `prompt` is 1–4000. Each session may have at most 20
  routines.
- **Cadence.** `every` keeps its cadence and skips slots missed while the machine slept.
- **Permissions.** The tool grants nothing. Each fired turn runs under the session's current
  permission mode and normal approvals. Creating, pausing, resuming and removing a routine is a
  normal MCP tool call under the harness's tool approval; `list` is read-only.
- **Plan mode.** `list` is allowed. `add`, `pause`, `resume` and `remove` are refused, matching how
  the memory gateway narrows Plan mode to read.
- **Harness scope.** Pi, Claude, Codex, Codex exec, ACP and Native all inject MCP, so all of them get
  the tool. Cursor and Antigravity get no app MCP, so they have no routines. They still render
  routine items and the panel if routines ever exist on them, for example after a harness switch.
- Codex exec can't queue a turn while busy, so a fire on a busy Codex exec session is skipped as blocked.
- **Harness switch.** A session's routines survive a harness switch. The new harness gets the tool if
  it supports MCP.
- **Glossary.** **Routine** is reworded to the app-owned meaning (S3 owns the edit).

## Behaviour

| ID | Starting state | Action | Expected outcome |
| --- | --- | --- | --- |
| R-1 | Pi session, idle | Agent calls `schedule` `add` with `every: "5m"` | Routine persisted for that session, appears in its Routines tab with its next fire time; `list` returns it |
| R-2 | Claude session, idle | Same as R-1 | Same outcome; the tool reaches Claude through the in-process SDK bridge and the token never appears in argv or `--mcp-config` |
| R-3 | Routine due, session idle | Timer fires | One user item labelled `Routine · <name>` with the routine's prompt; a turn runs; `runs` and `lastRunAt` update |
| R-4 | Routine due, session running a turn | Timer fires | The prompt is sent in `queue` mode; a second due fire before it is consumed is skipped and recorded, never queued twice |
| R-5 | Routine due, harness process stopped (not archived) | Timer fires | The session is started and the prompt delivered |
| R-6 | Routine due, session awaiting approval or with an active Goal | Timer fires | Nothing is sent; the skip is recorded; the routine re-arms for its next slot |
| R-7 | App closed across a due time | App starts | Recurring routines re-arm from now with no replay; expired one-shots are dropped and recorded |
| R-8 | One-shot `in: "1m"` | Fires | Delivered once, then removed from the store and the panel |
| R-9 | Routine exists | User clicks Pause, then Resume, then Remove in the Routines tab | Pause stops further fires; Resume re-arms from now; Remove deletes it; the agent's `list` reflects each change |
| R-10 | Session has routines | Session archived or deleted | Its routines are removed and its schedule capability is revoked |
| R-11 | Session A's capability | A raw gateway call names session B's routine id | Refused; B's routines are untouched |
| R-12 | Plan mode | Agent calls `add` | Refused with a clear message; `list` still works |
| R-13 | Claude session | Session starts | `CronCreate`, `CronList`, `CronDelete` and `ScheduleWakeup` are not available to the model |
| R-14 | Any session with an unpaused routine | Sidebar renders | The row shows the clock badge; removing or pausing the last routine clears it |
| R-15 | Pi session | Session starts | No `vocs-code-schedule.ts` extension is loaded; `schedule` comes only from `vocs-schedule` |

Owner of every row: the slice named in the Slices table. The integrated check is the lead's.

## Test seams

- **Scheduler core (R-3–R-8, R-10).** Unit tests on the scheduler, using a fake clock and a fake
  session host that records sends and reports idle, busy, stopped, awaiting or goal. This catches
  timing, coalescing, skip reasons and no-catch-up behaviour. It misses real adapter queueing. Add a
  `SessionManager` test in the shape of the existing goal-continuation and session-stop tests for
  delivery through `sendAs` with the routine source, the cold start, and the archive and delete
  cleanup.
  Layers: L0 L1, plus L3 session completion ownership, because it touches `session-manager.ts`.
- **Store.** Unit tests for the versioned file: atomic writes, quarantine of a corrupt file, per-record
  salvage, and the per-session cap. Layers: L0 L1.
- **Gateway and capability (R-1, R-11, R-12).** Gateway tests modelled on the intelligence gateway
  tests: token mint, re-attach, revoke, cross-session refusal, Plan-mode narrowing, and argument
  validation at the HTTP boundary. Layers: L0 L1.
- **Harness delivery (R-1, R-2, R-13, R-15).** Pi: the offline Pi runner loads the bridge and sees
  `schedule` from `vocs-schedule`, and the startup compatibility test no longer lists the retired
  extension. Claude: a bridge test that the server is relayed in-process and the token is absent from
  argv, plus an options test for `disallowedTools`. Codex exec: the token travels by env reference.
  Layers: L0 L1, plus the live harness checks (Pi and Claude) where TESTING.md requires them.
- **UI (R-3 label, R-9, R-14).** Component tests for the transcript badge, the Routines tab and the
  sidebar badge, plus one E2E that seeds a routine, sees the panel, pauses and removes it, and sees a
  labelled fire. Layers: L0 L1 L2.
- **Integrated acceptance (lead, after the last slice).** On `develop`, in a dev build, use a real Pi
  session and a real Claude session. Each asks for a one-shot `in: "1m"` and an `every: "2m"` routine.
  Observe the labelled fires. Pause and remove from the panel. Restart the app across a due time to
  confirm no replay. Live checks need provider credit. If credit is unavailable, the check is
  recorded as `gated`, owned by the lead.

## Prior art

- **The `vocs-memory` built-in** (memory MCP definition, `IntelligenceGateway`, the
  `resources/mcp/vocs-memory.mjs` thin client, `ClaudeGatewayBridges`, the Pi ephemeral bridge). The
  new server copies this end to end.
- **`ProjectRegistry`** in the intelligence registry, plus the `writeJson`/`readJson` helpers, for the
  versioned atomic store.
- **The PR 885 schedule extension**, for the grammar, next-fire arithmetic, per-record salvage and its
  test cases (`tests/pi-schedule.test.ts`). Port the logic into the app before deleting it.
- **Goal continuations** (`session-goal.ts`), for host-authored sends, busy gating and timer cleanup
  on teardown.
- **Shared skill items and their badge in the transcript**, for the routine label.
- **Right-panel tabs and the sidebar activity badge** (`sessionActivityBadge`).

## Slices

| id | slice | depends on | owns | acceptance | layers |
| --- | --- | --- | --- | --- | --- |
| S1 | Routine model, store and scheduler in main, wired into SessionManager, plus IPC and preload API | — | `src/shared/routines.ts` (new), `src/main/routines/**` (new), `src/main/session-manager.ts`, `src/main/session-types.ts`, `src/shared/transcript-types.ts` (`routine` receipt on user items), `src/main/handlers/routines.ts` (new), `src/preload/**` (routines API), `src/main/index.ts` (construct and wire scheduler and IPC only), tests for the above | R-3–R-8, R-10 at the scheduler and SessionManager seams; store tests | L0 L1 L3 |
| S2 | Prefactor: generalise gateway-backed built-ins so a second token-bearing server needs only a registry entry, with no behaviour change | — | `src/main/harness/pi-launch.ts`, `resources/pi/vocs-code-mcp.ts`, `src/main/harness/claude-gateway-mcp.ts`, `src/main/harness/claude.ts` (gateway split only), `src/main/mcp/index.ts` (secret-key push driven by a registry), their existing tests | All existing memory gateway, Pi MCP and Claude memory MCP tests green with memory as the only entry | L0 L1 L3 |
| S3 | `vocs-schedule` server and gateway, registration, Claude `disallowedTools`, PR 885 retirement, skill, docs | S1, S2 | `resources/mcp/vocs-schedule.mjs` (new), `src/main/routines/gateway.ts` (new), `src/shared/types.ts` (`MCP_BUILTIN_IDS`), `src/shared/builtin-tools.ts`, `src/main/mcp/index.ts` (builtin def and `projectInfo` branch), registry entries in Pi and Claude gateway lists, `src/main/harness/claude.ts` (`disallowedTools`), `src/main/index.ts` (gateway start and revoke wiring), `electron-builder.yml`, delete `resources/pi/vocs-code-schedule.ts` and `tests/pi-schedule.test.ts`, rewrite `resources/skills/schedule/SKILL.md` harness-neutral, `docs/ARCHITECTURE.md`, `docs/MCP.md`, `docs/GLOSSARY.md`, the Pi startup, offline-runner and e2e tool tests, and the id-pinning tests | R-1, R-2, R-11–R-13, R-15 | L0 L1 L3, plus live harness |
| S4 | Renderer: routine label in the transcript, Routines right-panel tab, sidebar clock badge, E2E | S1 | `src/renderer/**` (transcript message views, `RightPanel.tsx`, store tab types, `TitleBar.tsx` tab menu, new Routines tab component, sidebar row), `src/shared/ongoing.ts` only if the badge lives there, component tests, one new E2E | R-3 label, R-9, R-14 | L0 L1 L2 |

Ready first: S1 and S2 in parallel. Then S3 and S4 in parallel. S3 edits `src/main/index.ts` only for
gateway wiring; S1 has already landed its wiring. S4 doesn't touch main.

- [ ] S1 Routine model, store, scheduler and SessionManager delivery
- [ ] S2 Gateway-backed built-in prefactor
- [ ] S3 `vocs-schedule` MCP server, Claude native timers off, PR 885 retired
- [ ] S4 Routines UI: transcript label, right-panel tab, sidebar badge
- [ ] Integrated acceptance on `develop` (lead)

## Out of scope

- Firing into another session, or starting a fresh session per fire.
- Creating routines from the UI without an agent. The panel only lists, pauses, resumes and removes.
- An app-wide page listing routines across all sessions.
- Routines for Cursor and Antigravity, which have no app MCP.
- Cron expressions, or weekday and weekend rules.
- Firing while Vocs Code is closed. Off-device scheduling stays with Claude's cloud scheduler.
- Remote-device control of routines over the relay.

## Open

- None.
