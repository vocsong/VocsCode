# V Feature builders replace Mission mode

Status: draft for sign-off · 2026-11-30

Mission mode and a large-path `vfeature` run were two implementations of the same Lead/Builder pattern,
one enforced by the app and one by the playbook, with conflicting rules for landing and merging. This
removes Mission mode and everything built on it, and makes the playbook the one way to run a team:
the session you are talking to is the lead, every feature is built by configurable builders in their
own worktrees, and the playbook itself monitors, wakes and cleans up after them on any harness.

Supersedes [V Feature → Assignment from chat](2026-11-29-vfeature-assignment-handoff.md).

## Settled decisions

1. Remove Mission mode, Assignments, Mission Control, the Issue→PR preset and its Reviewer, and the
   app-run repository check runner (with `.github/vocs-code-policy.json` support). `vfeature` with
   `vverify`/`vreview`/`vmerge` is the only Lead/Builder path; its gates rest on the playbook.
2. Builders run headless, started by the lead from the playbook (no app tool, nothing new in the
   sidebar). Builder processes stay attributed to the lead session in the Processes panel.
3. The builder's harness, model and thinking effort are configurable. The bundled default is the lead
   session's own harness, model and effort. Any overlay layer overrides it with a **Builder** line in
   `notes/vfeature.md`; the owner's personal overlay sets Pi + `openai-codex/gpt-6.2-sol` + medium.
4. On removal, the app deletes Mission and Assignment data from userData and removes mission worktrees
   that are clean and whose branch is merged or pushed. Branches with unpushed commits are kept and
   listed. Former Lead/Builder sessions stay as ordinary, readable sessions.
5. If the configured builder can't start (CLI missing, signed out, model rejected), `vfeature` holds
   before dispatching any builder, shows the error and asks: fix it, or use the lead-session default
   for this run. It never silently switches.
6. Every feature, small or large, is built by a builder in its own worktree. The lead plans, briefs,
   monitors, verifies, reviews and merges. It doesn't write feature code, even when the builder is the
   same model.
7. The lead stays conversational while builders run and monitors all of them.
8. Monitoring belongs to the playbook, not the app. Builders have status files; a bundled watcher polls
   them at an interval derived from each builder's estimate; the lead re-reads every status at the
   start of each turn.
9. Wake channels: Claude's native background notifications and scheduled wakeups, and a bundled Pi
   extension that turns a status change into a follow-up turn. No Vocs Code wake endpoint. On any other
   lead harness, `vfeature` tells the owner at dispatch that it can't wake itself and will report when
   asked.
10. One deterministic cleanup script, shipped with the skills, runs after each slice lands, at the end
    of every run whatever the outcome, and as a sweep at the start of the next run.

Defaults:
- **Builder line:** `Builder: <harness> · <model> · <thinking>` (for example `Builder: pi · openai-codex/gpt-6.2-sol · medium`).
  `same-as-lead` uses the harness's own subagent tool with worktree isolation where it has one,
  otherwise the same CLI with the same model.
- **Launch:** Pi builders run as `pi -p --model <model> --thinking <level>` in their worktree.
  Other CLIs use the invocations in `vverify/independent.md`, with the model and effort applied.
- **Builder limits:** builders commit only on their own branch and never push or publish; the lead
  refuses a builder branch that has an upstream it didn't create. At most 3 builders run at once unless
  the overlay says otherwise.
- **Status file:** one JSON file per builder under the state folder's `builders/<run id>/`, holding
  id, slice, harness, model, thinking, worktree, branch, pid and process start time, started-at,
  estimate in minutes, status (`running | done | failed | stalled | stopped`), log path, ended-at and
  a one-line summary. The launcher writes the start fields; the builder writes its final status and
  summary; the watcher marks `failed` when the process has exited without one.
- **Polling:** every `clamp(estimate / 4, 1 min, 5 min)`. A builder is `stalled` when its log hasn't
  grown for 15 minutes or it has run for more than twice its estimate.
- **Cleanup rules:** stop leftover builder processes (matched on PID and start time), unlink junctions
  and symlinked folders before removing a worktree, remove a worktree only when it is clean and its
  branch is merged or pushed, delete merged local branches the run created, check no open PR targets a
  branch before deleting it, keep and list anything else, and prune run logs older than 14 days.
- Scripts are Node `.mjs` with no dependencies (every supported CLI already needs Node).
- The Pi wake extension ships in the skill pack. Vocs Code loads it into every Pi session; outside the
  app the skill tells the owner to copy it into `~/.pi/agent/extensions/`.

## Behaviour

- Starting a feature with `vfeature` in any session makes that session the lead. Its announce line
  names the builder it will use and where that choice came from (default or which overlay).
- With the owner's overlay, every builder runs as Pi on `openai-codex/gpt-6.2-sol` at medium thinking;
  without one, it runs on the lead's harness and model.
- An unavailable configured builder stops the run before any worktree or process is created, with the
  error and the two choices.
- After dispatch the lead returns to the conversation. A builder that finishes, fails or stalls
  produces exactly one report in the lead's chat: unprompted on Claude and Pi, or on the next message
  on other harnesses (which the lead said at dispatch).
- Asking the lead for status at any time lists every builder with its state, elapsed time against the
  estimate, branch and log.
- The independent verifier and reviewers are picked from the builder's model family, so GPT builders
  get Claude verification.
- After a slice lands, after a run ends (merged, held, failed or abandoned) and when the next run starts,
  no builder process, clean merged/pushed worktree or merged branch from that run remains; anything
  unpushed is listed in the report, not deleted.
- The app has no Mission switch, no `/mission` command, no Mission Control, no Mission settings or
  instructions, and no Lead/Builder badges. Existing Mission data is cleaned up once on first launch
  as in decision 4.

## Test seams

| Behaviour | Seam | Catches | Misses | Layers |
| --- | --- | --- | --- | --- |
| Builder config resolution and fallback hold | Skill text plus the skill-pack hash pin; a dry run of the overlay resolution in the launcher script | Wrong precedence, missing hold, wrong flags | Whether an agent follows the prose | L0 L1 |
| Status file, polling interval, stall and dead-process detection | Launcher and watcher scripts run against fake builders (short Node children that exit, hang or write status) | State transitions, estimate-based interval, exactly one change event | Real Pi or Claude runs | L1 |
| Cleanup rules | Cleanup script against a temp repo with merged, pushed, unpushed and dirty worktrees, a junction and a live fake builder | Never deletes unpushed work or a junction target; stops only matching PID and start time | Platform quirks beyond Windows and Linux CI | L1 |
| Pi wake | The Pi extension under Pi's extension test harness (or a stub of `pi.sendMessage`) | One follow-up per status change, no turn while the agent is busy | Live Pi model behaviour | L1 |
| Mission removal | Typecheck, unit suite and the E2E suite with the Mission suites deleted; a startup test seeding legacy Mission and Assignment data | No dangling imports or IPC, data cleanup keeps unpushed branches | — | L0 L1 L2 |
| Live acceptance | One opted-in `vfeature` run on a throwaway repo, with a Claude lead and with a Pi lead, both using Pi builders | Dispatch, wake, verify, merge and cleanup end to end | Other lead harnesses (reported as next-message only) | L3 |

The removal slice touches permission gating (Mission approval routing in `harness/permissions.ts` and
the tier tests), so it needs execution-level denial coverage that ordinary sessions are unchanged, and
it keeps the repository's human merge hold.

## Prior art

- `vfeature` large path, `vverify/independent.md` builder invocations and model-family table.
- `vmerge` cleanup rule (junction unlink, stacked-PR check): the cleanup script makes it deterministic.
- Vocs Code's Pi subagents extension: the follow-up wake with `triggerTurn` already used for
  background subagent completions.
- `legacy-mission.ts`: startup removal of a retired feature's userData.
- Process tracker and per-session Job Objects: builder processes are already attributed to the lead.

## Slices

Every slice that edits `resources/skills/` bumps `SKILL_PACK_VERSION` and the hash pin, so skill
slices land one after another.

| id | slice | depends on | owns | acceptance | layers |
| --- | --- | --- | --- | --- | --- |
| S1 | Builder config, always-delegate and harness expectations in the playbook | — | `resources/skills/vfeature/`, `resources/skills/vcore/SKILL.md`, `resources/skills/vverify/independent.md`, `src/main/skill-pack-bundle.ts`, `docs/GLOSSARY.md` | Builder line precedence, fallback hold and no-wake wording present; glossary drops Mission, Assignment and Mission Control and defines Builder and lead without Mission | L0 L1 |
| S2 | Launcher, watcher and cleanup scripts | S1 | `resources/skills/vcore/scripts/`, `tests/playbook-builders*.test.ts`, skill text that calls them | The status, polling and cleanup seams above | L0 L1 |
| S3 | Remove Mission and Assignment UI | — | `src/renderer/src/` Mission, Mission Control and Assignment surfaces, Composer and New Session switches, settings sections, transcript grouping, store slice, Mission E2E suites | App builds and E2E passes with no Mission entry points | L0 L1 L2 |
| S4 | One-time legacy data cleanup | — | `src/main/legacy-mission.ts`, its tests | Seeded Mission and Assignment data removed; unpushed branches and dirty worktrees kept and listed | L0 L1 |
| S5 | Remove the Mission and Assignment engine | S3, S4 | `src/main/mission-mode/`, `src/main/assignments/`, `src/main/mcp/mission.ts`, `resources/mcp/vocs-mission.mjs`, Mission hooks in harness launchers, permissions and session manager, shared Mission and Assignment types, IPC and settings, their tests, `docs/MISSION-MODE.md`, `docs/ASSIGNMENTS.md`, Mission sections of other docs | Typecheck, full unit suite and E2E green; denial tests prove ordinary sessions' permissions unchanged; human merge hold | L0 L1 L2 |
| S6 | Pi wake extension | S2, S5 | The extension in the skill pack, its load in the Pi launcher, its tests | Pi seam above; then the live acceptance run | L1 L3 |

Ready first: S1, S3, S4 in parallel. Then S2 (after S1) and S5 (after S3 and S4). S6 last.

Landing: S3, S4 and S5 can be built in parallel but merge together as one PR. Merged alone, S3 leaves a
former Lead able to restart its mission and misroutes Builder approvals, and S4 deletes data the live
engine still writes.

- [x] S1 Builder config, always-delegate and harness expectations
- [x] S2 Launcher, watcher and cleanup scripts
- [x] S3 Remove Mission and Assignment UI
- [x] S4 One-time legacy data cleanup
- [x] S5 Remove the Mission and Assignment engine
- [x] S6 Pi wake extension

## Out of scope

- A Vocs Code wake endpoint, an app tool to spawn builders, or showing builders as sidebar sessions.
- Wake channels for Codex, Antigravity, Cursor, native or ACP leads.
- Replacing Assignments, Mission Control, the Issue→PR flow, GitHub issue creation on start, or the
  app-run check gate.
- Changes to `vbugfix`, `vrefactor` and `vredesign`, which don't start builders today.

## Open

None.
