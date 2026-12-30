# Native review: where the draft went

30 December 2026 · part of [Native background review](2026-12-30-native-review.md)

The owner's draft is "Vocs Code · Native background review and verified delivery", draft 1.0, 30 December 2026, written against `4da92f6d`. Section and test numbers here are the draft's. If a document of this plan and the draft disagree, the plan wins. If something of the draft is in neither, that is a mistake to report.

Short names: **O** [overview](2026-12-30-native-review.md), **S** [slices](2026-12-30-native-review-slices.md), **I** [integration queue](2026-12-30-integration-queue.md), **A** [advanced verification](2026-12-30-advanced-verification.md), **K** [skill evaluation](2026-12-30-skill-evaluation.md).

## Sections

| Draft | Now in |
| --- | --- |
| Introduction, first-release decision, reading guide | O: introduction, settled decisions, roadmap |
| 1.1 People, bots, sessions | O: glossary, roles; repository glossary |
| 1.2 Runtime and independence | O: glossary, session configuration |
| 1.3 Changes, proof, delivery | O: glossary; batch, bisect and exact promotion in I |
| 2 Current state, product boundaries | O: what exists, settled decisions, safety rules; code claims below |
| 3.1 Responsibilities | O: roles |
| 3.2 Fit with the bot, parallel work, authority | O: how one change goes through, roles, safety rules |
| 4.1 Resolver | O: session configuration |
| 4.2 Examples | O: the same rules; checked by R03–R06, R10, N15 |
| 4.3 Independence | O: what the app says about independence |
| 4.4 Capability limits | O: which harness can review |
| 5.1 Opening a project | O: projects; S9 |
| 5.2 Modes and consent | O: projects, settled decisions; S5 |
| 5.3 Entry points | O: projects; S10 |
| 5.4 Adapters | A: project adapters; S23 |
| 6.1 Views | O: what you see; S1, S8, S9 |
| 6.2 Interruptions | O: what you see |
| 7 Job 421 | O: how one change goes through, example. Its criteria are the S0 fixture |
| 8.1 Triggers | O: what starts a review |
| 8.2 Binding | O: what a review is bound to, when the target branch moves |
| 8.3 Separation | O: reviewer isolation |
| 8.4 Briefs | O: what reviewers are told |
| 8.5 Selection | O: which axes run |
| 8.6 Evidence and format | O: the report, what a finding leads to, running the tests |
| 9.1 Original builder | O: repair; P0 |
| 9.2 Budget | O: budget and cost |
| 9.3 Investigator | O: repair, investigation and escalation; S7 |
| 9.4 Escalation | O: the same |
| 10.1 Policy and execution | O: verification and policy |
| 10.2 Levels | O: the same |
| 10.3 Develop | O: Vocs Code's develop path, pull requests |
| 10.4 Strict targets | O: the same section, last paragraph |
| 11.1–11.3 Ways to land, identity, first path | I: three ways, why the exact commit matters, S14 |
| 11.4 Exact integration | I: S15, S26 |
| 11.5 Bisection | I: S16 |
| 12.1 Foreground and limits | O: scheduling, budget |
| 12.2 When each check belongs | O: scheduling |
| 12.3 What saves money | I: S16; O: cost of CI |
| 12.4 Reuse | O: reusing results; S17 |
| 13.1–13.5 | A: S19, S18, S20, S21, S22 |
| 14 | K |
| 15.1 Integration points | O: architecture; owners per slice in S |
| 15.2 Records | O: records; I: records |
| 15.3 Operations | O: operations |
| 15.4 States | O: states, architecture |
| 15.5 Persistence | O: storage |
| 16.1 Restart | O: safety rules, after a restart |
| 16.2 Permissions | O: table in safety rules |
| 16.3 Sensitive data | O: safety rules, storage |
| 16.4 Visibility, incidents | O: log, safety rule 9 |
| 17.1 First slice | S: S1, S2 |
| 17.2 Work packages | S: all; stages below |
| 17.3 Pilot steps and metrics | O: roadmap; S0, S17 |
| 18 | Tests below; test placement in S: for every slice |
| 19.1 Decisions | O: settled decisions |
| 19.2 Still to measure | O: *proposed* values, budget; S0, S17 |
| 19.3 Sources | Below; outside links beside the text they support |

| Draft stage | Slices |
| --- | --- |
| 0 Baseline | S0 |
| 1 Verification view | S8 |
| 2 Onboarding | S9 |
| 3 First review release | S1–S7 |
| 4 Persistent queue | S14 |
| 5 Exact rehearsal | S15, S16 |
| 6 Optimize | S17 |
| 7 Advanced checks | S18, S21, S22 |
| 8 Timing and state | S19, S20 |
| 9 Skills | S24, S25 |
| Named without a stage | S10 standalone, S11 Antigravity, S12 runner, S13 verifier, S23 adapters, S26 direct, S27 hosted |

## Acceptance tests

| Draft test | What it checks | Slice |
| --- | --- | --- |
| R01 | The bot coordinates, one bound builder | S1 |
| R02 | New roles resolve like a job, each with a fresh context | S1 Standards, S2 Spec, S7 investigator |
| R03 | Different chat and job harnesses | S1 |
| R04 | Settings changed while queued or running | S1 |
| R05 | Effort missing, unsupported or raised by itself | S1 |
| R06 | A harness that takes only your own turns | S5 (held since S1) |
| R07 | Review without repair or merge | S1, again in S5 |
| R08 | A project without a policy | S9 |
| R09 | Only ideas | S5 |
| R10 | Same family where another is required | S8 (relationship shown since S1) |
| R11 | Rights tightened during work | S1 |
| R12 | Another job goes on meanwhile | S2 |
| E01 | The same event twice, restart during launch | S1, S6 |
| E02 | Edits after handover | S1 |
| E03 | A late result of an older candidate | S1 |
| E04 | New criteria, same commit | S2 |
| E05 | Standards passes, a criterion fails | S2 |
| E06 | Taste and an unproven suspicion | S1, S7 |
| E07 | An empty, broken or foreign report | S1 |
| E08 | Findings of both axes in one packet | S2 |
| E09 | The builder is gone, a reviewer isn't | S1 |
| E10 | Second round fails, or the job's limit comes first | S1, S6 |
| E11 | Pause or stop during a review | S1, S6 |
| E12 | A reviewer tries to edit, merge or leave | S1, S3 |
| E13 | Exit zero, zero tests | S8, S12 |
| E14 | The change weakens policy or helper | S8 |
| E15 | Plain folder, uncommitted work | S10 |
| E16 | Interrupted after sending a repair | S6 (S1 holds it) |
| E17 | An old profile; feature off | S1 |
| E18 | Allowed and not allowed skips | S8 |
| E19 | An old or foreign waiver | S8 |
| E20 | Local list clear, something else open | S8 |
| Q01, Q02, Q04 | Two writers, moved target, another commit | S15 |
| Q03 | Lost answer | S14, S15 |
| Q05, Q06 | One culprit, an interaction | S16 |
| Q07 | An incomplete matrix | S22 |
| Q08 | Reuse after a dependency changed | S17 |
| Q09 | A noisy benchmark | S21 |
| Q10 | A missing guard | S18, S19 |
| Q11 | A lost acknowledgement replayed | S20 |
| Q12 | A skill that loses a permission check | S25 |

## Contradictions in the draft

| # | The draft says | and also | Settled |
| --- | --- | --- | --- |
| 1 | E15 (plain folder, uncommitted) belongs to V1 (18.2) | Standalone review comes after the pilot (5.3) | After: S10. Until then the app says it isn't supported |
| 2 | V1 is complete when all V1 tests pass (18.4); R08, E13, E14, E18–E20 are among them | Those test the verification view and onboarding, stages 1 and 2 of their own (17.2) | They move to S8 and S9. The first release is S1–S7 |
| 3 | Stages 1 and 2 come before review (17.2) | Review is the smallest useful release (introduction, 17.1) | Review first |
| 4 | Reviewers are read-only (4.3) | They run approved checks and cite runs (3.1, 8.4, 8.6) through a runner nobody has (8.3) | Two stages: the builder runs the described test, the runner comes in S12 |
| 5 | The investigator reproduces and compares revisions (9.3), in V1 (R02, 17.2) | The first slice has none (17.1), and there is nowhere to run it | Read-only in S7, running after S12 |
| 6 | A changed base makes runs stale (8.1), and the target tip is part of an unchangeable candidate (8.2, 15.2) | Only affected proof is refreshed (10.1) | Patch, brief and rules bind a review. The tip is in `BaseCheck`, with rules for when it survives |
| 7 | Review, then verify (7.2) | Verify, then review (10.1) | Builder's focused proof, review, then all required checks. Full verification first only where a repository demands it |
| 8 | The coordinator, a model, sends the repair (7.2, 9.1, 15.3) | The host creates it when a finding is confirmed (15.4) | The host. Otherwise it costs a bot turn and fails with updates off |
| 9 | Standards and Spec run side by side (7.2, 9.2) | Start with one reviewer per computer (12.1) | One after the other, without seeing each other's report. Two later |
| 10 | Round two covers all axes that apply (9.2) | Only the flagged ones (7.2, 8.3) | Flagged axes, and any whose files or criteria the repair touched. The maximum stays four |
| 11 | One investigation per unresolved cause (12.1) | A bounded budget per job (9.2) | One automatic one per job; more if you say so |
| 12 | A detached worktree is useful for the reviewer (8.3) | Git metadata and later edits must stay out of reach (8.3, 16.2) | An export without Git data |
| 13 | A project-wide Verification view is part of the experience (6.1) | Extend the job card before a dashboard (15.1) | Card in S1, view in S9 |
| 14 | Operations and intents belong to the later queue (17.2, stage 4) | V1 must never start or send twice (E01, E16) | `Operation` comes with S1, the queue with S14 |
| 15 | An interrupted review is replaced by a new one (16.1) | Budgets aren't reset and stale calls count (9.2) | Up to two replacements, within the hard limit of nine |

Three more were between the draft and the repository or the owner's decisions: draft or ready pull requests, a model that changes between building and review (allowed, recorded and shown), and `vreview`'s other-model commands (its criteria are used, not its commands).

## Code claims, checked again

Checked on 30 December 2026 at `8ed28b9c`. The one commit since the draft moved the SQLite stores; it changed nothing in `src/main/bots`, `src/shared/bots.ts`, the harnesses, `.vstack` or CI.

| Claim | Result |
| --- | --- |
| Version 0.14.0; bot harnesses Claude, Pi and Antigravity | Right |
| 1–20 jobs, default 3; 10 automatic turns; 3 failed checks | Right (`src/shared/bots.ts`) |
| Job settings and `addSession` as described | Right (`jobs.ts`, lines 640 and 696) |
| Follow-ups use the first session | Right, and more exact: the first one that **still exists**. That is why a removed builder is dangerous |
| 71 rules, 83 checks, 16 formal, ceiling V2, no keys | Right |
| Three offline and four E2E shards; no `merge_group` | Right |
| Store is version 2 and validated | Right, but it drops unknown fields, so "small additive references" (15.5) would be lost on a downgrade |
| Antigravity takes only direct turns | More exact: its chat does. The session layer accepts a bot's message to a job, and the bot's tools allow that only in a turn that answers you |
| The app merges with `gh pr merge` | That is the documented command for agents. The app uses GitHub's `mergePullRequest` with the expected head |
| — | New: a second session in a working job takes no extra place today, so reviews need their own limit |
| — | New: the develop rule doesn't require an up-to-date branch, and re-running CI repeats the old merge commit |
| — | New: the policy has no check for the bots E2E suite |

Not checked: your live settings, installed harness versions, real run times and what a provider charges.

Pinned sources of the draft: [Vocs Code at 4da92f6d](https://github.com/vocsong/VocsCode/tree/4da92f6d1441686e59f07b22ac68753d3a6ac314) and [VStack at 5765ccc8](https://github.com/vocsong/vstack/tree/5765ccc8663eda887c1912b6abd7cb533e7afe27), with its [operator guide](https://github.com/vocsong/vstack/blob/5765ccc8663eda887c1912b6abd7cb533e7afe27/docs/operator-guide.md), [review](https://github.com/vocsong/vstack/blob/5765ccc8663eda887c1912b6abd7cb533e7afe27/skills/vreview/SKILL.md) and [independent verification](https://github.com/vocsong/vstack/blob/5765ccc8663eda887c1912b6abd7cb533e7afe27/skills/vverify/independent.md). Its slides are the origin of the idea, not evidence about another team's tools, cost or speed.
