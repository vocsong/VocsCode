# Assignments and Mission Control

Status: **Phase 1 built and merged; the exit-gate run is next.** On `develop`: the Assignment store and its audit log (every mission has a
Classic Assignment), app-run repository checks that gate finishing, and the Issue→PR preset's engine
(independent Reviewer, checks on the reviewed commit, draft PR, CI watch, ready for review, merge
SHA), Mission Control (the screen, its New assignment form and issue picker), and Vox Bot intake (the
renamed assistant reads the queue and proposes new Assignments for the owner to approve). Not yet: the
live exit-gate run.

This is the project's adaptation of the *Vox Bot + Mission Control* spec (28 November 2026): Vox Bot
turns intent into durable work, Mission carries it out, Mission Control makes it inspectable, and
GitHub stays the source of truth for PR, CI and merge state.

## Terms

| Spec | Here |
| --- | --- |
| Work Item | **Assignment**. "Work Item" is Azure DevOps's term. |
| Mission run | A **mission** (Mission mode's Lead and Builders) working on an Assignment: one of its runs. |
| Vox Bot | The in-app bot, formerly called Vesta ([VESTA.md](VESTA.md)). The rename is display-only; internal `agent:*` ids, `Vesta` code symbols and settings keys stay. |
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
| 1 | Assignment store, audit log, a Classic Assignment for every mission, owner-only `assignments:list/get` | **Merged** (PR 708) |
| 2 | Check policy file, app-run checks on the candidate commit, verification records, finishing gated on required checks | **Merged** (PR 709, owner-reviewed) |
| 3a | Issue→PR preset: `assignments:create`, the Reviewer, review rounds, checks on the reviewed commit, draft PR, investigation variant | **Merged** (PR 710, owner-reviewed) |
| 3b | CI reading on the PR head, marking the draft ready, the merge SHA | **Merged** (PR 711) |
| 4 | Mission Control: sidebar entry with the needs-you count (a rail mark in Zen), the queue, the inspector (pipeline, next step, review, checks, PR, timeline), the New assignment form | **Merged** (PR 712, visuals approved by the owner) |
| 5 | Vox Bot rename and intake (`list_assignments`, `get_assignment`, `create_assignment` through the approval gate), the issue picker in New assignment | **Merged** (PR 714, owner-reviewed) |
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

## Issue→PR preset

`assignments:create` starts an Issue→PR Assignment: the request, optional acceptance criteria and
issue link, a variant, the Lead's harness settings, and an idempotency key. A successful start is
reused for the same key, including concurrent retries and after a restart. A PR-bound assignment
needs a committed `.github/vocs-code-policy.json` with at least one required check; an investigation
needs neither a policy nor an issue.

- **GitHub issues are optional.** In Mission Control, pick an existing issue or paste its URL to
  link it. With no URL, the desktop form defaults to creating an issue for PR-bound work on Start.
  Uncheck the option to start without one. Investigations never create an issue. Only the desktop
  owner can request creation; Vox Bot can still submit assignments without creating issues.
- **Creating an issue** sends the brief and criteria to the project's GitHub `origin` via the signed-in
  GitHub CLI, after validating the check policy and before starting the Lead on that commit. The
  URL appears on the Assignment and in the Lead's brief. If the issue is created but the Lead
  doesn't start, retrying the same request in the same form reuses the URL. If GitHub's result is
  uncertain, that form won't create another issue: check the repository and paste the issue URL if
  it exists, or turn off issue creation.

- **Variants** set the Lead's plan and the Reviewer's bar: *feature* (acceptance flows tested), *bug*
  (a test reproduces it and fails without the fix), *ui* (verified in the running app with real
  assertions; a screenshot alone is not proof), *investigate* (no code changes; it ends with findings,
  no PR, and finishing is refused while the mission branch has commits).
- **The Reviewer** is a third Mission role. The app starts it on the first `finish_mission`, on the
  Lead's harness and model, in **Plan** (locked there, like the Lead), in the Lead's worktree, nested
  under the Lead in the sidebar. Its tools are `review_diff` (everything the mission changed, from its
  start commit to the candidate) and `submit_review` (a verdict, a summary, findings marked blocking or
  suggestion). `approve` is refused while a finding blocks, `changes` without one. It gets the request
  and criteria with each review request, and its earlier findings when the work comes back. The
  user's instruction add-ons do not apply to it.
- **The loop.** `finish_mission` asks for a review of the current commit and keeps the report.
  `changes` sends the findings to the Lead; it reworks and finishes again, which asks for a new review
  of the new commit. After three rounds asking for changes the mission waits on the user, and finishing
  is refused until they reply. A Reviewer that ends without a verdict is reminded once; a second time,
  or an error or the user deleting it, abandons the request (no round counted).
- **Approval is bound to a commit.** On `approve` the app runs the required checks on exactly that
  commit and opens a **draft** PR only if they pass; a commit added after the approval needs a new
  review. Checks that fail return the mission to work, with the results to the Lead.
- **CI and ready** (`src/main/mission-mode/ci.ts`). Once the draft is open the mission waits on GitHub
  (stage `ci`; the Assignment counts as Running, not Needs you). Every minute the app reads the PR's
  head, draft state and checks with `gh`. Only the checks the base branch requires gate (all of them
  when it requires none); a PR with no checks at all passes after five minutes. When the gate passes
  the app runs `gh pr ready` and the stage becomes `ready`: the owner reviews and merges. A failed
  check returns the mission to work with each failure and its link for the Lead. A PR head the
  mission did not push stops the watch (its CI no longer speaks for the reviewed commit). The watch
  survives a restart (`MissionRecord.ci`), tells the Lead after five unreadable answers in a row, and
  gives up after three hours with the draft left as it is.
- **Merge receipt.** When the PR merges (the existing PR poll), the app reads the merge commit from
  GitHub and keeps it on the mission record and the Assignment (`pr.mergeSha`), for Classic missions
  too. The app still never merges.
- **Stages** (`MissionRecord.stage`, shown on the Assignment): working → reviewing → verifying →
  publishing → ci → ready (or published, for a local finish or an investigation). A restart turns a
  review, check run or publish that was cut short back into `working`; nothing restarts by itself, and
  the next finish asks again (publishing finds an existing PR by its branch). The audit log gets
  `review.requested` and `review.returned` (commit and verdict only, never the findings' text).

Tests: see [TESTING.md](TESTING.md) (Assignments row).
