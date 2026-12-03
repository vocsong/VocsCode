# Builder activity signal

Status: signed off · 2026-12-01

A Lead that dispatches playbook Builders can sit on a parked label (Merged, PR, Idle) while its
Builders work. PR 796 fixed the label on Windows by spotting the detached `builders.mjs _supervise`
process, but that only works where the Windows session Job keeps the process attributed. Pi Leads on
macOS/Linux, and every paired web shell, still see nothing. This feature has each Builder record the
Lead session that started it, and the app publishes running Builders as background work. The signal
then works on every platform, every harness except Cursor, and the web shell.

## Settled decisions

1. **Builders are full background work** (owner, 2026-12-01). A running Builder keeps the PC awake,
   holds `/goal` auto-continuation, and holds the Lead's "Turn finished" notification and unviewed
   dot until it settles, exactly like a background subagent.
2. The app passes its session id to every process it starts for a session as `VOCS_CODE_SESSION_ID`:
   each harness launch that can take an env (Claude, Codex app-server, Codex exec, Pi, ACP presets,
   Antigravity), Native's shell tool, and the session's terminal tabs (so `!` commands get it too).
   Cursor's SDK has no env option, so a Cursor Lead gets none.
3. `builders.mjs start` records `leadSession` (from `VOCS_CODE_SESSION_ID` when it is a safe id
   token matching the IPC session-id schema, `^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$`;
   else absent), `leadCwd` (its working directory), and `processStartedAt` (the supervisor's OS
   creation time in epoch milliseconds when the process snapshot provides a finite number) in the
   status file; all three are optional, and older status files without them stay valid.
4. The main process attributes a Builder to a session by `leadSession`. Without one, it uses
   `leadCwd` only when exactly one unarchived session has that cwd; otherwise the Builder is not
   attributed.
5. A Builder counts as live only when its status is `running` or `stalled`, **and** the OS process
   table has its PID with a start time consistent with the record's `startedAt`. A dead or reused
   PID never shows.
6. Builder activity is a new **ongoing source** (`builders`) with a new **ongoing kind**
   (`builder`). It rides the normalized `ongoing` event and `SessionMeta.ongoing`, so it reaches
   the paired web shell. It is never persisted, like the other ongoing sources.
7. A Builder item carries only remote-safe fields: id `builder:<run>/<id>`, label `<slice> · <branch>`,
   detail `running` or `stalled`, and `startedAt`. No PID, path or command line.
8. Builder activity must attach to the Lead even when the Lead has no live adapter (for example,
   after an app restart, before the session is opened).
9. The sidebar's Builder count becomes the larger of (ongoing `builder` items, the Windows
   supervisor-process count from PR 796), so nothing double-counts during the transition.

Defaults: the app scans the playbook state folder (`<main checkout>/.vocs-code/playbooks/builders/*/*.json`)
of every main checkout that an unarchived session lives in. It scans on the process tracker's
sampling cadence (currently 10 s) and resolves each checkout once per session cwd.

## Behaviour

| ID | Starting state | Action | Expected | Owner |
| --- | --- | --- | --- | --- |
| BA-1 | Any harness except Cursor, any platform | The session's agent runs a shell command | `VOCS_CODE_SESSION_ID` equals the app session id in that command's env; same in a terminal tab of that session | S1 |
| BA-2 | `VOCS_CODE_SESSION_ID` set | `builders.mjs start …` | Status file has `leadSession` = that id and `leadCwd` = the launcher's cwd; without the env var, `leadSession` is absent and nothing else changes | S2 |
| BA-3 | A merged session; a status file in its checkout's state folder with `leadSession` = its id, status `running`, live PID | App samples | Session gets one ongoing item of kind `builder`; the sidebar row reads `1 builder`; the header counter counts it; the same appears in the paired web shell | S3 |
| BA-4 | Same as BA-3 but the PID is dead, or alive with a different start time, or the status is `done`/`failed` | App samples | No builder item | S3 |
| BA-5 | Status file without `leadSession`; exactly one session has `leadCwd` as its cwd | App samples | That session gets the item; with two such sessions, none does | S3 |
| BA-6 | Builder item present on an idle Lead whose turn just ended | Turn finishes | "Turn finished" / unviewed dot waits until the Builder settles; KeepAwake stays on; `/goal` continuation waits (existing ongoing behaviour) | S3 |
| BA-7 | Builder status turns `stalled` | App samples | The item's detail reads `stalled`; the strip says the Builder stalled | S3 |
| BA-8 | App restarted with a Builder still running | App starts, Lead not yet opened | The Lead's row still reads `1 builder` | S3 |
| BA-9 | On develop with S1–S3 merged | From a merged session's terminal tab, `builders.mjs start` a trivial Builder | Row reads `1 builder` from the status file (works with the Windows process path disabled); returns to Merged after the Builder exits | S4 |

## Test seams

- BA-1: adapter option/spawn-env assertions per harness (the existing Claude `buildOptions().env` and Pi `spawnTool` env tests are the model); `terminalEnv` unit test; Native `runBash` env. Misses: what the CLI forwards to its own tool shells (covered by BA-9 for the terminal path). L0 L1.
- BA-2: `builders.mjs` script tests (start against a temp state folder). L1.
- BA-3–BA-8: a main-side builder-activity module tested with fixture status files, a fake process snapshot and a fake clock; SessionManager integration for attaching to an inactive session and for the ongoing deferral rules; renderer tests for the label, strip headline and stalled text. Session-manager changes also need the L3 session completion ownership check. L0 L1 L3.
- BA-9: E2E against the built app (extend `e2e.processes` or add a suite). L2.

## Prior art

- `SessionMeta.ongoing`, `SessionEvent { type: 'ongoing', source, items }`, `SessionStream.syncOngoing`, KeepAwake and the unseen/turn-finished deferral rules (wiki: *Ongoing background work stays separate from SessionStatus*).
- `ProcessTracker` and `classifySessionOngoingProcesses` for the process table; `isBuilderSupervisor`, `useLiveBuilders` and `sessionActivityBadge` from PR 796.
- `pi-launch.ts`'s `VOCS_CODE_*` env vars; `tests/claude-subagent-cap.test.ts` and `tests/pi-startup-compatibility.test.ts` for env assertions.
- `builders.mjs` status record validation and its tests.

## Slices

| id | slice | depends on | owns | acceptance | layers |
| --- | --- | --- | --- | --- | --- |
| S1 | Session id in every launch env | — | `src/main/harness/{claude,codex-app-server,codex-exec,pi-launch,acp-launch,antigravity}.ts`, `src/main/harness/native/**`, `src/main/terminal.ts`, new `tests/harness-session-env.test.ts`, `docs/OPERATIONS.md` (env table) | BA-1 | L0 L1 |
| S2 | Builders record their Lead | — | `resources/skills/vcore/scripts/builders.mjs`, `resources/skills/vfeature/SKILL.md` (status JSON), `src/main/skill-pack-bundle.ts` (version + hash), builders script tests | BA-2 | L0 L1 |
| S3 | Builder activity as ongoing work | — (reads the S2 field names from this spec) | `src/shared/ongoing.ts`, `src/shared/session-types.ts`, new `src/main/builder-activity.ts`, the minimal hooks in `src/main/session-manager.ts` / `session-stream.ts` / `index.ts`, `src/renderer/src/components/OngoingActivityStrip.tsx`, `src/renderer/src/live-builders.ts`, `sidebar/SessionRow.tsx`, their tests, `docs/GLOSSARY.md` (Builder activity) | BA-3–BA-8 | L0 L1 L3 |
| S4 | Integrated acceptance E2E | S1, S2, S3 | `tests/e2e.processes.test.ts` (or a new `tests/e2e.builders.test.ts`) | BA-9 | L2 |

Ready first, in parallel: S1, S2, S3. Then S4.

- [x] S1 Session id in every launch env
- [x] S2 Builders record their Lead
- [x] S3 Builder activity as ongoing work
- [x] S4 Integrated acceptance E2E

## Out of scope

- Cursor Leads (no env option in its SDK); they fall back to `leadCwd` (decision 4) and PR 796's Windows process path.
- Showing Builder progress (turns, log size) beyond `running`/`stalled`.
- Stopping a Builder from the strip.
- Removing PR 796's process-based detection (it stays as the fallback for Builders with no Lead fields).

## Open

- None.
