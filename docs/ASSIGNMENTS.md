# Assignments and Mission Control

Status: **Phase 1 in progress.** Built: the Assignment store and its audit log (every mission has a
Classic Assignment), and app-run repository checks that gate finishing. Not yet: Mission Control (the
screen), the Issue→PR preset, the Reviewer, and Vox Bot intake.

This is the project's adaptation of the *Vox Bot + Mission Control* spec (28 November 2026): Vox Bot
turns intent into durable work, Mission carries it out, Mission Control makes it inspectable, and
GitHub stays the source of truth for PR, CI and merge state.

## Terms

| Spec | Here |
| --- | --- |
| Work Item | **Assignment**. "Work Item" is Azure DevOps's term. |
| Mission run | A **mission** (Mission mode's Lead and Builders) working on an Assignment: one of its runs. |
| Vox Bot | The in-app bot, today called Vesta ([VESTA.md](VESTA.md)). The rename is display-only; internal `agent:*` ids and settings keys stay. |
| Your Dot / Bot C | **Voxy**, the owner's Dot (OpenAI dots in ChatGPT): an external client that will reach Vox Bot through MCP later. Not the same thing as Vox Bot. |

## Decisions of record (owner, 2026-11-28)

1. **Phase 1, single writer.** Build the spec's Phase 1 on one desktop. Durability is a state version
   (`rev`) per saved change, idempotency keys, an append-only audit log, and finding a PR again by its
   stable branch name after a restart. Leases, fencing ids and a transactional outbox wait until
   several devices or runners can write (Phase 4). Process ownership stays out.
2. **Every mission has an Assignment.** The Mission switch, `/mission` and New Session with Mission on
   create a **Classic** Assignment (today's Mission mode flow). The **Issue→PR** preset adds a
   Reviewer, app-run checks and draft→ready. One engine, one queue.
3. **Required checks come from the repository**, read from the **base branch**, never the candidate:
   `.github/vocs-code-policy.json`. (`.vocs-code/` is in every repo's git exclude, so it cannot hold a
   committed file.) The Lead may add acceptance checks to an Assignment, never remove required ones.
4. **The app runs the checks**, in the mission's worktree, after confirming HEAD is the exact
   candidate commit and the tree is clean, with a scrubbed environment (no API keys or tokens; the
   policy may allowlist variables). Results are [verification records](VERIFICATION-RECORDS.md).
5. **Merging stays with the owner.** The app opens a draft PR once local checks and review pass,
   reads CI with `gh pr checks`, marks it ready when required CI passes, and confirms the merge SHA
   after the owner merges. No auto-merge and no deploy in Phase 1.
6. **Mission Control** opens in the main pane, from the top of the sidebar, with a needs-you count
   (in Zen, a mark at the top of the dot rail).

Defaults that come with them: presets are built in and versioned; the Reviewer is a read-only (Plan)
session whose harness and model sit beside the Builders' in Settings, and after three review rounds on
one Assignment it asks the owner; starting an Assignment authorizes one normal push and a draft PR,
with no plan-approval step; Phase 1 intake is Vox Bot, a New assignment form and an issue picker (no
polling or webhooks); audit metadata is kept 180 days.

## Phase 1 plan

| Step | What | Lands |
| --- | --- | --- |
| 1 | Assignment store, audit log, a Classic Assignment for every mission, owner-only `assignments:list/get` | **Built** |
| 2 | Check policy file, app-run checks on the candidate commit, verification records, finishing gated on required checks | **Built**; held for review (new execution path, scrubbed environment) |
| 3 | Issue→PR preset: Reviewer, draft→ready, CI reading, restart reconciliation by branch | Held for review (permission gating) |
| 4 | Mission Control: queue, inspector, decision panel, setup | Held for before/after screenshots |
| 5 | Vox Bot rename and intake (submit, list, status), issue picker | Held for review (assistant allowlist) |
| 6 | Exit gate: issue → checks → draft PR → owner merge on a throwaway repo, restart without duplicates | Live run, by agreement |

Later phases (signed GitHub webhooks, Voxy MCP intake, opt-in auto-merge, cloud control state) are
out of Phase 1.

## What is live

**Statuses.** A Classic Assignment follows its mission one to one:

| Mission state | Assignment status | Queue |
| --- | --- | --- |
| `running` | `running` | Running |
| `waiting_user` | `needs_you` | Needs you |
| `interrupted` | `interrupted` | Needs you |
| `pr_open` | `pr_open` | Needs you (review and merge) |
| `done_local` | `done_local` | Done |
| `ended` | `merged` or `closed`, as GitHub reported | Done |
| `stopped` | `stopped` | Done |

Deleting a run's Lead session stops a running Assignment and marks the run `leadDeleted`; the
Assignment itself stays.

**Storage.** `<userData>/assignments/records/<id>.json`, one atomically written record per Assignment;
`<userData>/assignments/audit/YYYY-MM.jsonl`, the audit log.

**Invariants** (`src/main/assignments/service.ts`):

- One writer: every change runs on one queue, in order.
- Saved before visible: the record is written first; only then does it replace the live copy and get
  its audit lines. A failed write changes nothing.
- `rev` rises by one per saved change, and every audit line carries the `rev` it produced. A line
  that could not be appended leaves a gap in the revs, which is visible; nothing fills it in later.
- The mission id is the dedup key: a mission reporting the same state again (its start, each saved
  change, every restart) never creates a second Assignment or a second line.
- Mission mode never waits on Assignments. A failed Assignment write is logged; the next report of
  that mission repairs it, keeping the owner's request.
- The audit log holds ids, states, actors and links: never the request text, prompts, transcripts,
  diffs or command output. Lines are never rewritten; retention deletes a whole month once it ended
  more than 180 days ago.
- `assignments:*` is for the desktop owner only: refused for agents, paired browsers and the local
  web client, and from any frame but the trusted window. The change push carries nothing.

## Repository checks

A repository opts in with `.github/vocs-code-policy.json` on its base branch:

```json
{
  "version": 1,
  "checks": [
    { "id": "typecheck", "run": "npm run typecheck", "timeoutMinutes": 20 },
    { "id": "unit", "run": "npm test" },
    { "id": "e2e", "run": "npm run test:e2e", "required": false }
  ],
  "env": ["NODE_OPTIONS"]
}
```

`id` is lowercase letters, digits and dashes; `run` is one command line; `required` defaults to true
and `timeoutMinutes` to 30 (1–120); `env` names extra variables the checks may see. Unknown fields,
duplicate ids or anything else that does not match make the policy invalid, and a mission with an
invalid policy cannot finish until the base branch fixes it.

- **Pinned where the mission started** (`src/main/assignments/policy.ts`): the policy is read from
  git at the commit the mission started from (`MissionRecord.startSha`), never from the worktree or
  the mission branch. Work under check cannot weaken its own checks; a policy change takes a reviewed
  change on the base branch and applies to the next mission.
- **Run by the app** (`src/main/assignments/checks.ts`), never chosen by a model: one at a time, in
  the Lead's worktree, through a non-login shell (`cmd.exe /d` on Windows, `/bin/sh` elsewhere, so no
  AutoRun or profile script re-adds variables). The environment is scrubbed to system and path
  variables plus the policy's `env` names: no provider keys or tokens from the app's environment. The
  checks still run as the user, with the user's files; scrubbing covers the environment, not the disk.
- **Exactly one commit.** Before anything runs, HEAD must be the candidate and the tree clean
  (untracked files included); afterwards HEAD must be unchanged and no tracked file modified, or every
  result is `BLOCKED` and discarded. Untracked output a check leaves behind is allowed.
- **Outcome.** `pass` when every required check is `PASS`; `fail` when one fails or times out;
  `blocked` when a required one could not run or was discarded. Optional checks are reported, never
  gating.
- **Evidence** stays local under `<userData>/assignments/evidence/<missionId>/<runId>/`: a head-and-tail
  log per check and a version 1 [verification record](VERIFICATION-RECORDS.md) whose entries are bound
  to `value:candidate` (the commit) and `value:policy` (the policy digest). The mission record and the
  Assignment keep the latest run's summary; the audit log gets one `checks.recorded` line per run (the
  commit and the outcome, nothing else).
- **In Mission mode** the Lead can call `run_checks` at any time on a clean worktree with no shared
  Builder working in it. `finish_mission` runs the required checks itself, reusing a passing run on the
  same commit and policy, and publishes only on `pass`; otherwise the Lead gets each result and the end
  of each failing log. The PR's Verification section lists the app-run results first, apart from what
  the Lead reports. Stopping or ending a mission stops a run in progress.

Tests: see [TESTING.md](TESTING.md) (Assignments row).
