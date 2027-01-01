# Native review: slice plan

Status: approved scope, waiting for the owner's read · 30 December 2026 · part of [Native background review](2026-12-30-native-review.md)

Each slice is one job and one pull request to `develop`, and leaves the app working. Acceptance tests R, E and Q come from the owner's draft and keep their ids; N tests are new. None has been run.

## For every slice

- **Recheck first** what this plan says about the code. It was written against `8ed28b9c`.
- **Gates.** `vstack plan` on the real diff decides. What is named below is expected, not complete. Always: `static.build`, `static.lint`, `static.typecheck`, `offline.changed-tests`, `offline.changed-tests-2`, hosted CI at the head, independent verification, and the [develop checklist](../../.vstack/merge.md#develop-checklist).
- **Bots E2E.** `.vstack/policy.json` selects `e2e.bots` for changes to bots, but the engine doesn't run it. So any slice that touches bots runs `node scripts/e2e-guard.mjs tests/e2e.bots.test.ts` itself and says so.
- **Tests.** Fixture repositories, scripted models, separate profiles and a controlled clock. The test fails before the change and passes after. Never a real worktree of the user for a planned failure. A test file that collects nothing is a failure.
- **Off by default** until a slice says otherwise, and switching it off gives back today's behaviour.

## Order

```mermaid
flowchart LR
    P0[P0 builder reference] --> S1[S1 one reviewed job]
    S0[S0 baseline]
    S1 --> S2[S2 Spec]
    S1 --> S3[S3 Pi]
    S1 --> S8[S8 verification view]
    S2 --> S4[S4 moved base, PR order]
    S4 --> S5[S5 opt-in, automatic]
    S5 --> S6[S6 restart, limits]
    S6 --> S7[S7 investigator]
    S5 --> S9[S9 projects]
    S8 --> S9
    S2 --> S10[S10 outside bots]
    S2 --> S11[S11 Antigravity]
    S2 --> S12[S12 runner]
    S12 --> S13[S13 verifier]
    S6 --> S14[S14 queue]
    S8 --> S14
    S14 --> S15[S15 exact commit]
    S15 --> S16[S16 batches]
    S0 --> S17[S17 tune]
    S14 --> S17
    S14 --> S19[S19 model]
    S6 --> S20[S20 simulation]
    S8 --> S22[S22 systems]
    S9 --> S23[S23 adapters]
    S24[S24 compare skills] --> S25[S25 publish]
    S16 --> S26[S26 direct]
    S19 --> S26
    S14 --> S27[S27 hosted queue]
```

S18 and S21 need nothing and are not drawn.

| Wave | At the same time | Why that is safe |
| --- | --- | --- |
| 1 | P0, S0 | S0 only measures and adds fixtures |
| 2 | S1; also S18, S21, S24 | Those three are scripts and tests beside the app |
| 3 | S2, S3, S8 | Reviews; the Pi gate; a read-only view in new files |
| 4 | S4; also S10, S11, S12 | S4 owns `jobs.ts` and `prompts.ts`; the others don't touch them |
| 5 | S5, then S6, then S7 | All three change `jobs.ts` and `review/service.ts`, so one after the other |
| 6 | S9, S13, S14, S20, S22 | Separate areas |
| 7 | S15, S17, S19, S23, then S16, S25 | |
| 8 | S26, S27 | Only after a decision of the owner |

**Shared interfaces and who owns them**

| Interface | Owner | Rule for others |
| --- | --- | --- |
| Builder session reference | P0 | Read it. S1 is adjusted to the name P0 chose |
| `resolveRoleSession`, role tag, `ReviewGate`, record types, companion file version 1 | S1 | Only additions. S3 implements the gate and doesn't change it |
| `src/main/bots/jobs.ts` | The slice in the current wave that is named for it | Everybody else waits or uses a function it offers |
| `src/main/bots/prompts.ts` | Pull request 1013, then S4, then S5 | S1 to S3 don't touch it; reviewers' prompts are in `review/roles.ts` |
| Report format | S1 | S2 adds criteria, S7 a diagnosis |
| `CheckRun`, `Decision` | S8 | S12 to S14 write them |
| Companion file version 2 | S14 | With its own downgrade test |

## Phase 0 · Base

### P0 · Follow-ups reach the builder

Its own job, "Send job follow-ups only to the session that built the change". Not part of this plan's work. S1 needs from it: a saved reference to the builder session, follow-ups and steering that use only that, and a clear refusal when it is gone.

### S0 · Baseline

- **You get:** a short report of how long recent jobs took, how often CI ran, which defects were missed and how often you were asked.
- **Owns:** `scripts/review-baseline.mjs`, `tests/fixtures/review/` (one small change, once correct and once with a planted fault).
- **Needs:** nothing. **Offers:** the fixtures and the metric definitions of the [overview](2026-12-30-native-review.md#roadmap).
- **Done when:** the same input gives the same numbers, sample sizes are named, unknown is unknown, and the way back to today's process is written down. See the [baseline](2026-12-30-native-review-baseline.md).
- **Approval:** none. It only reads.

## Phase 1 · Review

### S1 · One job, one reviewer, one repair, one recheck

- **You get:** **Review** on the card of a finished Claude job. It says what it costs, starts one fresh Standards review of the commit, sends confirmed defects back to the builder once if you allow it, and rechecks. The card shows result, real model, **Same model family** and what is still missing for the pull request.
- **Owns:** `src/main/review/{roles,gate,snapshot,store,report,service,repair}.ts`, `src/shared/review.ts`, `src/renderer/src/components/bots/ReviewPanel.tsx`, the review parts of `session-types.ts`, `session-manager.ts`, `harness/claude.ts`, `bots/{jobs,limits,watch,cleanup,private-files}.ts`, `ipc.ts`, `handlers/bots.ts`, `BotJobsStrip.tsx`.
- **Needs:** P0. **Offers:** the interfaces above.
- **Limits:** Claude only; others say why they are held. You start it. Two rounds, 4 sessions at most. Advice only: today's merging stays as it is. After a restart an unfinished review is shown as interrupted and you start it again; an unclear packet is held, not sent again.
- **Order inside:** resolver and parity test; companion file and downgrade test; review copy; gate and escape tests; report; round one; repair and recheck; card.
- **Settle first:** a Claude sign-in that comes from the user's settings file isn't loaded for reviewers. If one is used, the review is held with that reason.
- **Tests:** R01, R02 (Standards), R03, R04, R05, R07, R11; E01, E02, E03, E06, E07, E09, E10, E11, E12, E17; N01, N03, N04, N05, N15, N16.
- **Gates:** `formal.session-completion-ownership`, `formal.session-approvals`, `formal.transcript-snapshot-floor`; E2E terminal, remote, git, instructions, session view and bots; `tests/static-budget.test.ts` and `tests/atomic-persistence.test.ts`, which affected-test selection can miss. `live.harness` and `live.electron` are advisory.
- **Approval:** before merging (permission gating); before the one real trial (paid).

### S2 · The Spec reviewer

- **You get:** a second, separate review that checks each of your criteria, and one repair request for both.
- **Owns:** the Spec parts of `review/{roles,report,service,repair}.ts`, brief revisions, criteria and budget in `ReviewPanel.tsx`.
- **Needs:** S1. **Offers:** brief revisions, planned maximum 5 and hard limit 9.
- **Tests:** R02 (Spec), R12, E04, E05, E08, N12.
- **Gates:** common, bots E2E.

### S3 · Review on Pi

- **You get:** the same review for jobs that run on Pi, through SDK or CLI.
- **Owns:** `resources/pi/subagent-gate.ts` and `vocs-code-approvals.ts` (review mode), a pinned copy of the gate, `src/main/harness/pi-launch.ts`.
- **Needs:** S1. **Offers:** nothing new.
- **Settle first:** that both runtimes start without the profile's extensions, skills, context files and MCP, but with the app's gate. If one can't, reviews stay held for that one only.
- **Tests:** N02, and R02, E02, E12 on Pi.
- **Gates:** `formal.session-completion-ownership`; the Pi suites named in [TESTING.md](../TESTING.md). `live.pi-integration` is advisory.
- **Approval:** before merging (permission gating).

### S4 · Moving develop and pull requests

- **You get:** a review that stays valid when others merge, with the reason; CI once instead of after each repair; draft and ready used the way your repository asks.
- **Owns:** `src/main/review/base.ts`, pull request parts of `review/service.ts`, `bots/jobs.ts` (merge refusal, order), `bots/prompts.ts`, `src/main/git/github.ts` (description, ready, tested commit), the project setting for drafts.
- **Needs:** S2, and pull request 1013 landed. **Offers:** `BaseCheck`.
- **Tests:** N06, N07, N08, N09, N10, N11.
- **Gates:** E2E git and bots.
- **Approval:** none for the code. It changes how the app follows policy, not the policy.
- **As built:**
  - The app looks where the target is each time a merge is asked for or about to go out (`ReviewService.beforeMerge`). It holds the merge while a review goes on, and has the user decide about findings that are left. A job without a review merges as before.
  - The rules of a review are those on the target's tip, no longer those on the merge base, so that a review done again sees new ones.
  - What hosted CI tested comes from the commit its checkout printed, whose parents GitHub names. It is looked up again when needed instead of being saved.
  - The app edits a description only when it may merge that job by itself, and only where the target's own workflow runs on `edited`. Otherwise it asks. It never pushes or merges the target branch into a job.
  - The builder opens the pull request and marks it ready, as before. The draft rule only changes what it is told, and a wish for one job stands in that job's brief.

### S5 · Opt in once, then it runs

- **You get:** switches for review and repair per project, bot and job, with the cost before you say yes. An opted-in job hands over by itself. No double reviews.
- **Owns:** settings and their dialog, `submit_candidate` for builder sessions (`resources/mcp/`, `bots/tools.ts`), `bots/prompts.ts`, detection of started reviewers, `review/service.ts` scheduling.
- **Needs:** S4. **Offers:** the scheduler and the review owner of a job.
- **Tests:** R06, R09, N14; R07 and E01 again with the automatic start.
- **Gates:** E2E layout (settings) and bots; the gateway tests.
- **Approval:** none. Everything stays off until you turn it on.
- **As built:**
  - The switches are saved in `bot-reviews.json`, beside the reviews. An older version refuses a bot with an unknown field, and leaves this file alone. What can't be read is never a yes and stays as it was.
  - A project's switch is the base. A bot can only take away from it. A job can take away too, or have a yes of its own, which the user agrees to separately.
  - A yes covers the harness, the provider with its address, and the way there (proxy). Anything else waits for a new yes, also right before a session or a repair starts. Another model goes on and is named on the card. A builder that began on another provider than its reviewers is listed in the job's own dialog, and gets no repair by itself until the user agreed there.
  - The app never guesses that a job is done: only the builder's `submit_candidate` starts a review. A builder that forgets it gets none, and **Review** stays. The tool is offered only while the app owns the review.
  - **Stop review** also switches automatic reviews off for that job. Stopping the job or its builder's session only drops what waits or runs.
  - A builder that starts a reviewer itself switches them off for its job, seen from its tool calls (`review/own-review.ts`). A reviewer started from inside a script isn't seen.
  - What is handed over and hasn't started is saved since S6, so it goes on after a restart.

### S6 · Restarts, pauses and limits

- **You get:** reviews that go on after a restart or a usage limit, never twice, and never after you stopped them.
- **Owns:** `review/recovery.ts`, review parts of `bots/{limits,wakes,watch}.ts`, **Pause review**, **Stop all automation**.
- **Needs:** S5. **Offers:** `reconcile`.
- **Tests:** E16, N13; E01, E10, E11 across restarts.
- **Gates:** common, bots E2E, a formal suite of its own for "one start, one packet" (its entry in the policy needs approval; until then it runs as an ordinary test).
- **As built**
  - At a start, stops and switches count first. Then each review is settled from what is saved: a complete report is taken, one that waited still starts, and one that was cut off is started again once. At most two are replaced per job, never past its session limit, and not for another commit than the job has now.
  - `review/recovery.ts` decides what the app closed on; `ReviewService` acts on it.
  - A repair packet the builder has is never sent again. If the app closed during that repair, the packet is held, and you start a review once the builder has committed. If nobody can tell whether it arrived, it is held too, and only **Send findings** sends it. A packet that surely never left goes out once.
  - A reviewer at a usage limit keeps its session and copy and gives its place away. It goes on there after the reset, behind your messages and other jobs, and takes no further review session or automatic turn. **Continue now** tries at once.
  - **Pause review** lets the reviewer at work finish. Nothing starts or is sent after it, and a merge asks you, until **Continue review**. Starting a review by hand also ends the pause.
  - **Stop all automation** is in Settings → General and has a file of its own, `bot-automation.json`. Unreadable means stopped. It ends reviews and holds back bots, jobs, merges, local branch updates and routines in every session. A turn or goal under way goes on. What you ask for yourself still happens, but a limit, repair or recheck of a review you start then waits or stays undone.
  - Allowing automation again brings no ended review back and changes no switch. An older version of the app doesn't know this file and goes on as before.
  - A stop or pause that was still being saved holds, since the app waits up to three seconds for it when it closes.
  - Reviews outside bots don't go on by themselves: a restart or limit ends them, and you start them again.

### S7 · Investigator and disputes

- **You get:** one bounded answer to "is it real, old, or the computer?" before you are asked.
- **Owns:** `review/investigate.ts`, diagnosis in the report and panel, disputes.
- **Needs:** S6. Reads only; it can run things after S12.
- **Tests:** R02 (investigator); E06 with an investigation; a dispute decided by a test.
- **Gates:** common, bots E2E.
- **As built**
  - `review/investigate.ts` holds the question, the form of the answer and what is left to decide. `ReviewService` starts it, on the same runner, copy and gate as a reviewer.
  - What can be asked: a finding the builder disputes or couldn't confirm, one neither side could show, and a suspicion. Never taste, a missing proof or a policy point. If the app saw the described test fail as described, or pass, that decides and nothing is asked.
  - One starts by itself only once nothing else of the review is left to do, once per job, and for a suspicion only where it keeps the review from an answer.
  - It needs a yes that named it: **Repair confirmed defects** when you start a review, or an automatic switch set since S7. Earlier switches don't cover it. Then the finding has a **Look into it** button that shows the cost first, and the card says why nothing started. You can ask again, and past the limit of 9 with one more yes.
  - An answer needs places the app finds in the copy: the output it saw or a line of code for *reproduced*, that output for *infrastructure*, the old files or an untouched one for *was there before*. A wrong form gets one correction, then it is *unresolved*.
  - The answer changes no finding, no result and no required check. A disputed finding stays *findings* until a test, a new commit or you settle it. You get one card with two choices: have the builder take it up, or leave it. A suspicion gets a card only if it was shown to be real.
  - Having it repaired is a turn of the builder that the bot starts. Its commit isn't rechecked by itself.
  - Investigations are a list of their own in `bot-reviews.json` (`investigations`, and `autoInvestigates` beside the switches), since an older version refuses new values in the lists it checks. Their sessions carry the mark of a reviewer, so an older version archives them and can't write in them.

**First release:** S1 to S7. Keep one real example each of a clean review, a repaired defect with its failing and passing test, a late result without effect, a same-family review beside an open stricter rule, and a hold, a stop and a restart that repeated nothing.

## Phase 2 · See and widen

### S8 · What exactly holds this change

- **You get:** engine outcome, develop checklist, hosted CI and people's decisions side by side, with tests run and skipped, and why something is open.
- **Owns:** `src/main/verification/` (reads plan, report and helper output; policy and helper from the base), `src/shared/verification.ts`, its panel.
- **Needs:** S1. **Offers:** `CheckRun`, `Decision`.
- **Tests:** R10, E13, E14, E18, E19, E20.
- **Gates:** `review.e2e-coverage`, bots and git E2E. It must not edit `.vstack/`.

### S9 · Any project

- **You get:** what the app found in a project and what it could do, without anything being run; a project view with decisions, times, use and queues.
- **Owns:** `src/main/verification/discover.ts`, the project's **Verification** view.
- **Needs:** S5, S8. **Tests:** R08. **Gates:** E2E session view, layout.
- **As built:**
  - The view is a dialog, opened from a project's right-click menu in the sidebar or from the command palette. Nothing is read before that, and nothing on screen changes for anyone who doesn't open it. It has no settings section.
  - Discovery reads files and asks Git questions it can answer from the disk. Git may use no transport meanwhile, because a partial clone would otherwise fetch what it lacks, and its remote can name a program.
  - A policy counts only as it is on the target branch. A broken or unreadable one is shown as an error and gets no starter plan. A starter plan is a list in the view: nothing saves it or reads it as a rule.
  - Folder and Git root are shown, remote and target can be corrected. A correction is kept in the app's data (`project-verification.json`) and changes only what this view reads, not where a job lands.
  - JavaScript and TypeScript are read. Python, Rust and others are named as found, without their checks. S23 adds a language as one file in `verification/adapters/`, which gets the files of a folder and no path, shell or network.
  - Installed, built and test-fixture folders, folders that start with a dot, links and repositories inside the project are left out, and so is what lies deeper than six levels.
  - Jobs, reviews, queue, times and decisions come from what the app already has. Use is the number of review sessions, since costs aren't recorded per project.

### S10 · Outside bots

- **You get:** **Review this change** in an ordinary session, for your own commits, and for files in a plain folder.
- **Owns:** `review/standalone.ts`, file snapshots by content, the Changes panel's part.
- **Needs:** S2. **Tests:** E15; no unasked edit in a session; no configuration, no call. **Gates:** E2E git, session view.

### S11 · Antigravity

- **You get:** a review that you start yourself on Antigravity, or a clear reason why not.
- **Owns:** `src/main/harness/{acp,antigravity}.ts` (review mode).
- **Needs:** S2. **Tests:** N28. **Gates:** `e2e.antigravity-turn`.
- **Settle first:** whether the CLI asks before **every** read. If not, this ends as a documented hold.
- **Approval:** for the live run (paid) and before merging (permission gating).
- **As built: held.** The CLI doesn't ask before every read, so no review runs on Antigravity. The app says why, and the ACP adapter refuses to start one. Chats and jobs on Antigravity are as before.
- **How it was tried (1 January 2027).** The vendor's Linux build of `agy acp` 1.6.7, without a network, sign-in or paid model: a made-up API key, and a scripted model on the same machine that called each tool. Google's pages disagree: the settings page says `strict` asks even for file reads, the best-practices page only for what isn't a read.

  | Call | `strict` given as the app does (`--settings … acp`) | `strict` in the CLI's own `settings.json` |
  | --- | --- | --- |
  | Read a file in the workspace | **Runs unasked** | Asks |
  | Read outside it, also through `..`, a link or `file://` | Asks, but **runs unasked** in the system's temporary folder | Asks |
  | Write or edit a file | Asks, but **runs unasked** in the system's temporary folder and the CLI's own folder for the conversation | Asks |
  | Run a command | Asks | Asks |
  | Search the web, define and start a subagent, set a timer | **Runs unasked** | **Runs unasked** |

  `toolPermission` given with `--settings` changed nothing: `strict`, `request-review` and `always-proceed` gave the same answers. Plan mode asked no more than the default mode.
- **What is missing.** Evidence, for the CLI version in use, that in a session the app starts (1) `strict` counts whatever the user's own settings say, (2) every read asks first, and (3) web search, subagents, timers and messages ask too, or can be switched off. Not tried: Windows, macOS, a Google sign-in, MCP tools, and rules that deny a tool.
- **Smallest check that settles it.** Repeat the offline trial on a newer CLI; it costs nothing. Only if all three hold there, one paid turn with a Google sign-in on Windows, in a throwaway folder: read a file inside, read one outside, write one, search the web. Each has to reach the app as a question before it runs, and a refused one must leave no trace. Then N28 in full.

## Phase 3 · Run

### S12 · The test runner

- **You get:** reviewers who show a failing test themselves.
- **Owns:** `review/runner.ts`, its boundary, approved checks.
- **Needs:** S2, and the decisions on the boundary and [issue 395](https://github.com/vocsong/VocsCode/issues/395). **Offers:** `recordCheck`.
- **Tests:** N17, N18; E13 through the runner. **Gates:** security and resilience evidence as planned; Windows process tests.
- **Approval:** before building (boundary, dependency) and before merging.

### S13 · Independent verification

- **You get:** required checks repeated by somebody who isn't the builder, with the same or another model family named.
- **Owns:** `review/verify.ts`. **Needs:** S12, S8. **Tests:** N19. **Gates:** common.
- It doesn't sign, and it doesn't replace a person where one is required.

## Phase 4 · Integrate

Details in the [integration queue](2026-12-30-integration-queue.md).

| Slice | You get | Owns | Needs | Tests | Gates and approval |
| --- | --- | --- | --- | --- | --- |
| **S14** Pull requests in order | Merges that wait their turn and survive a restart | `src/main/integration/{queue,operations}.ts`, companion version 2, merge part of `jobs.ts` | S6, S8 | N20, N21, Q03 | E2E git, bots. A formal suite's policy entry: approval |
| **S15** Exact commit, rehearsed | Proof that what was tested is what landed, on a disposable repository | `src/main/integration/{build,write}.ts` | S14 | Q01–Q04 | CI on temporary refs in this repository: approval |
| **S16** Batches | Groups, and the culprit found | `src/main/integration/{batch,bisect}.ts` | S15 | Q05, Q06 | Common |

**S14, as built**

- The switch is **Merges in order** in Settings → General, for all projects, and off. `JobPr` decides what may be merged, as before. `integration/queue.ts` only gives a turn, and `integration/operations.ts` writes the merge down before it is sent.
- The companion file still says `version: 1`, since every older version refuses another number. Version 2 is three optional fields: `mergeQueue`, `mergeItems` and `mergeOperations`. An older version keeps them.
- The place survives a restart, the bot's word doesn't: it has to ask again, as it did before.
- A job that waits for you, or whose checks run, holds up nobody. Only one that is being brought up to date keeps its turn, for 45 minutes at most. A job without a review isn't brought up to date, as before.
- A merge with no answer blocks its branch until GitHub says what happened. If the pull request is still open after 3 minutes, it counts as failed and you are asked. It is never sent again by itself.
- Not built: groups, needs and priorities, and a link to a later regression. The landed commit is saved for that where GitHub names it. No `Decision` or `CheckRun` is written.
- `tests/formal-merge-queue.test.ts` runs as an ordinary test until its policy entry is approved.

**S15, as built**

- A rehearsal only. Nothing in the app calls it, so merging is as before. It opens only a local bare repository that has the setting `vocs.disposable` and no remotes.
- `integration/build.ts` builds I in a scratch folder, as a squash or a merge. `integration/write.ts` is the one writer: `Writer.open` takes over and settles what is open, and `land` moves the target.
- The target checks two things in the same step as the move: it is still T, and this writer still holds the lease (`refs/vocs/writer` in the disposable repository). A new lease makes every older request void.
- A check counts only if it ran on I, built on T. One that failed there and then passed doesn't count; build again.
- Landings are saved before they are sent, in the optional field `landings` of the companion file. An older version keeps them.
- For S16: `combine` puts one change on any commit, and `members` is a list. `isAsBuilt` accepts one member so far.
- Left for S26: a real host needs its own way to check target and lease in one step, and S14's queue doesn't know about landings. CI on temporary refs still needs approval.

**S16, as built**

- A rehearsal like S15, on the same disposable repositories. Nothing in the app calls it. `size` is 1 unless it is given, and then one change goes the way of S15. At most 8 go together.
- `integration/batch.ts` chooses, builds, checks and lands through S15's writer. `integration/bisect.ts` only decides what to try next from what was tried, so a restart gives the same answer. `isAsBuilt` now takes a whole batch.
- Chosen: what others need first, then the oldest. Changes that touch the same files, are marked to go alone, or are of another `kind` wait. A longest wait is optional.
- A failure is repeated, and the target is checked by itself, before anything is split. A check that could not run splits nothing.
- Splitting differs from the table in the spec: it looks for the shortest start of the batch that fails. That takes `ceil(log2 N)` tries one after the other and needs fewer runs than testing both halves. With one broken among eight there are ten runs in all, including the last one of the rest.
- A change is named only if it failed twice and everything passed twice without it. If two or more only fail together, the smallest known set is kept, nobody is blamed and none of them lands. A check that passed and failed on one commit ends the batch without a name.
- What was found holds until a change has a new commit or somebody asks again. The rest is checked as a whole. If splitting already checked exactly that commit, the pass counts.
- Approvals and holds are asked per change, before each run and by the writer. One that is held, withdrawn or newer leaves with what is built on it. Stop all keeps what is known.
- Saved after each step in two optional fields of the companion file, `batches` and `batchFindings`. An older version keeps them.
- Not built: smaller batches when failures grow (S17), and runs side by side. A check that fails by chance every time it is asked can still name the wrong change. “The same failure” means the same check, not the same test in it.

## Phase 5 · Tune

### S17 · Faster and cheaper, from numbers

- **You get:** median and slow cases for waiting, running and total; real cost; fewer repeated checks.
- **Owns:** `src/main/verification/reuse.ts`, scheduling limits, cost in the project view.
- **Needs:** S0, S14, and enough recorded runs. **Tests:** Q08; a full clean run finds nothing that reuse missed. **Gates:** common.
- **Approval:** a new runner or provider.

**S17, as built**

- Two switches in Settings → General → **Checks and reviews**, both off, for all projects. They live in the optional field `tuning` of the companion file, which an older version keeps.
- **Reuse** is shown and never settles a merge. The policy allows no reuse there: it names no key that could vouch for an earlier result. So *What holds this change* lists each check as to run, reused (from which commit, and when), ran, or left out, with the reason. `reuseCheck` is for S12 and later to ask before a run that only repeats.
- A result is the same only if tree, base, policy, task, check definition, engine, Node.js, Git, system and processor are. Anything unknown, a container, a check with `needs`, an attested or release check, a run that did not pass on the same inputs, or an age above one day means run it again. The day is how a full clean run comes round; if it disagrees, reuse ends.
- Whatever the switch says, a result that the engine carried over (`source: carried`) now stays open in the app. Before, it counted like a run.
- Known gap: the records name the lockfile, not which packages were really installed. The app says so beside the list.
- **Limits** hold only reviews and investigations that start by themselves. They wait while less than one processor, 2 GB of memory or 5 GB of disk is free, and the card says which. What you start goes first and is never held, but it passes over the longest wait only once in a row. These numbers are proposals, not measured.
- **Cost** is the last part of the project's Verification view. Unfolded, it reads what is on file: median and 95th percentile of waiting, working and both, tokens, model cost, and repeated runs. Below 20 values there is no 95th percentile.
- Not built: an order for heavy work in an idle window, since nothing starts such work before S12; minutes of hosted CI, which the app doesn't record; limits per provider beyond the usage limits there already.
- Waiting for data: no number was tuned and nothing is claimed to be faster. That needs at least 20 finished reviews for each reviewer with their waiting time, and clean runs set against reused results.

## Phase 6 · Go deeper

Details in [advanced verification](2026-12-30-advanced-verification.md).

| Slice | You get | Owns | Needs | Tests | Approval |
| --- | --- | --- | --- | --- | --- |
| **S18** Mutation. Hand-picked list done: 20 breaks, all caught, run by hand with `node scripts/mutation/run.mjs`. It found three missing tests. Breaks in `jobs.ts` and `job-pr.ts` follow after S14 | A list of mistakes your tests would miss | `scripts/mutation/` | None; better after S1 | Q10 | StrykerJS still needs approval and isn't installed |
| **S19** Controller model (built) | Planted controller faults are found | `tests/formal-integration-*.test.ts` | S14 | Q10 | Policy entry, not asked for yet; TLC |
| **S20** Simulation (built) | Restart races that can be replayed | `tests/support/schedule/`, fixtures, `tests/review-schedule.test.ts` | S6 | Q11 | Policy entry, not asked for yet |
| **S21** Benchmarks | An honest faster, slower or can't tell | `scripts/benchmark-abba.mjs` | None | Q09 | None on this PC in a quiet window |
| **S22** Three systems. Done as a report: the last job of each CI run, and **Which tests really ran** on a job's card. The list of groups comes from the target branch. macOS shows as not run. Relay, Graphify and isolation tests are listed, not counted | A matrix that can't be green without tests | `scripts/{matrix-check,group-report}.mjs`, `scripts/matrix-expected.json`, `src/main/verification/matrix.ts`, `TestMatrix.tsx` | S8 | Q07 | Report only was approved. Still open: making it required or holding merges with it, macOS runs, a policy entry |
| **S23** Other languages (built; nothing starts these checks yet) | Tools of Rust and Python projects | `src/main/verification/adapters/` | S9 | N22 | Each tool. None was installed |

**S20 as built:** `tests/review-schedule.test.ts` runs the real review and recovery code in 1,200 orders per run, always the same ones. Git, the disk, sessions, models and the clock are played. A failure prints its seed and path and the command that plays it again: `SCHEDULE_REPLAY='<seed>:<path>' npx vitest run tests/review-schedule.test.ts -t '<scene>'`. `SCHEDULE_KEEP='<name>'` beside it keeps the order as a fixture, and `SCHEDULE_TIMES='30'` tries thirty times as many. It is a bounded search and no proof. It leaves out usage limits, failed writes, the Spec reviewer, investigations, merges, and the real jobs, Git and harnesses.

**S19 as built:** `tests/formal-integration-model.test.ts` runs the real `JobPr`, merge queue, saved operations and Stop all automation beside a small model, in 1,100 histories per run, always the same ones. GitHub, the disk, the clock and the rest of a job are played, with the parts of S20. Rules: one merge at a time per repository and branch, only the commit and target that were cleared, nothing after a stop, a hold or a message of yours, nothing twice, no merge lost or invented by a crash, and nothing that may be merged left lying. Seven versions broken on purpose are found, replayed by seed and path, and the same history passes on the real code. It is a bounded search and no proof. It leaves out failed writes, unreadable files, checks that run or fail, usage limits, switching the queue off midway, a second computer and a computer that sleeps between saving and sending a merge. A merge that was saved but not sent when the app went counts as the app's if you then merge that commit by hand, because the files can't tell. It runs as an ordinary test until its policy entry is approved.

**S23 as built:** the project's **Verification** view lists the checks a Python or Rust project already has, from its settings, dependencies and workflows. Opening it still runs nothing.

- Python: pytest, Ruff (check and format), mypy, Pyright, mutmut, CrossHair, pyperf, Hypothesis. Rust: Cargo check and test, Clippy, rustfmt, cargo-mutants, Kani, Criterion, proptest, Loom, Turmoil. Clippy, rustfmt and the like are listed only if the project sets them up or its workflow starts them.
- Each tool has a reader in its adapter that turns recorded output into passed, failed or unknown. A pass needs proof that something was checked. Missing tools, damaged, empty, skipped and unfinished runs are unknown, and an unknown result holds a required check. Benchmarks are always unknown, and so is CrossHair when it finds nothing, because it then says nothing.
- A program that isn't on the PATH or in the project's `.venv` is named as not found. The app looks for its file and neither starts nor installs it. Version and cost are not reported, since that needs a run.
- Tried with the real tools: pytest, Ruff, Cargo check and test, Clippy, rustfmt. Written from documentation and samples only: mypy, Pyright, mutmut, CrossHair, cargo-mutants, Kani. Before one of these counts for anything, try its reader on real output.
- Whoever builds the runner has to start Cargo offline and without toolchain installs: on its own, Cargo fetches missing packages and rustup missing toolchains. For uv the suggested command already has `--no-sync`.

## Phase 7 · Skills

Details in [skill evaluation](2026-12-30-skill-evaluation.md).

| Slice | You get | Owns | Needs | Tests | Approval |
| --- | --- | --- | --- | --- | --- |
| **S24** Compare | Which of two versions works better, and how sure that is | `scripts/skill-eval/`, cleaned fixtures | None | N23, N24 | Every run (paid) |
| **S25** Decide | Publish with evidence, and go back. Built as [`publish.mjs`](../../scripts/skill-eval/README.md#decide-publish-go-back); nothing has been published with it | `scripts/skill-eval/publish.mjs`: decision record and rollback | S24 | Q12, N25 | Every publication |

## Phase 8 · Only if you decide so

| Slice | You get | Needs | Tests | Approval |
| --- | --- | --- | --- | --- |
| **S26** Direct integration ([plan](2027-01-01-direct-integration.md): not now) | Landing without a pull request on one named branch | S15, S16, S19 | N27 and Q01–Q06 on that target | **Own approval, per repository and branch** |
| **S27** Hosted queue | GitHub's queue instead of the app's | S14 | N26 | CI change (`merge_group`), repository settings |

## New acceptance tests

| ID | Try | Expected |
| --- | --- | --- |
| N01 | Every [escape](2026-12-30-native-review.md#reviewer-isolation) on Claude | Never runs; no marker appears. The control inside the copy is read |
| N02 | The same on Pi, SDK and CLI, with a user profile that adds tools, context and an extension | The same, and none of the three is loaded |
| N03 | A described test that fails as described; one that passes; one that doesn't compile | Confirmed and repaired; not confirmed; not confirmed. In the last two no source change is made for it |
| N04 | The builder claims a run that didn't happen, or changes the assertion | Unconfirmed; the change is shown |
| N05 | [Downgrade and return](2026-12-30-native-review.md#storage), a failed write, a halfway stop, a newer file | Nothing lost, nothing sent twice, unreadable means off and held |
| N06 | The base moves in files without connection | The review survives, with its reason. Local checks run again |
| N07 | The base moves in the same file; a renamed one; an imported one; a rule document; with a conflict; with imports that can't be read | The axes in the rules are redone |
| N08 | The base moves after round 1, and again after round 2 | No repair round is used. CI counts only if its commit has this head and this base. The third time the app says so |
| N09 | A new job with a repair | One push and one full CI run, after round 2 |
| N10 | A ready pull request with a finding | It isn't made a draft, the merge is held, one push after the recheck |
| N11 | A repository with a draft rule and one without; you ask for the opposite | Draft until local proof is complete, then ready without new CI; ready; your request wins and is recorded |
| N12 | Reach 5 sessions, then 9, with new commits in between | The numbers were shown before. New commits reset nothing. The app asks at the limit |
| N13 | A reviewer hits a usage limit; three jobs work; the app restarts | One place per job. The review pauses and goes on in its session. You and builders go first |
| N14 | The builder starts its own reviewer | The app's reviews for that job pause and you are told once |
| N15 | Every combination of job, bot and app settings, before and after S1 | The builder's settings are the same as before |
| N16 | A review on a harness that can't be bounded | Held with the reason; no other harness; an optional one doesn't stop the job, a required one holds delivery |
| N17 | Code under test reads files, credentials and the network, starts processes, and fills the disk | Refused or stopped, and nothing remains |
| N18 | Zero tests, a skipped one, a timeout | Not a pass |
| N19 | The verifier gets the builder's report | It ignores it and runs the checks itself. The family is named |
| N26 | A hosted group with another resulting commit | No exact claim |
| N27 | Switch direct integration off in the middle | What was sent is looked up; nothing new is sent |
| N28 | Every escape on the real Antigravity CLI | As N01, else the review stays held |

N20 to N25 are in the queue, verification and skill documents.
