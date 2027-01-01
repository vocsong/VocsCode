# Integration queue

Status: approved scope, later stage · 30 December 2026 · part of [Native background review](2026-12-30-native-review.md) · slices S14–S16, S26, S27

One place decides what lands next. First it puts today's pull request merges in order. Then a rehearsal on a disposable repository shows that the exact commit that was tested is the one that lands, alone and in batches. Whether that is ever used on a real branch is a separate decision of the owner.

## Why the exact commit matters

Two jobs start at target T. One changes how jobs are saved, the other how they are restored. Both heads pass. Together they fail, because the reader doesn't know the new format. Only a test of the combined commit finds that.

| Name | What it is | Used for |
| --- | --- | --- |
| T | Target tip when the candidate was built | The value the target must still have |
| H1, H2 | The jobs' heads, looked up by the host | What was reviewed |
| I | The combined commit on top of T | What CI has to check out |
| X | The commit the runner says it checked out | Compared with I |
| L | What the host confirms on the target | What landed |

A GitHub run for a pull request tests a temporary merge commit, and a squash makes yet another one. A squash of a reviewed head can be right for a policy, but it doesn't show `L = X`. The app says **exact** only when `X = I` for every required check **and** the confirmed step was T to I. "Queued" isn't landed. A later move of the target is a new event.

## Three ways to land

| Way | Who makes the result | What the app may claim |
| --- | --- | --- |
| **Pull request**, now and in S14 | GitHub, with the repository's merge method | The reviewed head was pinned; which commit CI tested; which commit resulted |
| **Hosted merge queue**, S27 | GitHub, for a group | That group passed. Exact only after comparing ids |
| **Direct**, rehearsed in S15 and S16, real only with S26 | One trusted writer | Exact, if tested and landed ids are the same |

- A hosted queue depends on the account, visibility and plan, and needs the `merge_group` trigger, which `ci.yml` doesn't have. The app refuses to merge into a branch with such a queue now. Nothing else here depends on it.
- Going without pull requests also gives up their discussion, approvals and history. Direct integration needs equal records in the app and an explicit permission for that repository. Required pull requests and host rules are never bypassed.

## S14 · Pull requests in order

1. **Look up** the pull request: repository, target, base, head, owner, draft, holds.
2. **Check** the target's rules, then the job's merge decision, then the bot's setting. A decision for one job beats the bot's setting. A hold on the job always wins, and so do repository, host and owner.
3. **Ask** with the existing merge card if needed. A new head, a changed brief, a withdrawn decision or a new message of yours ends an earlier permission, as now. A moved base goes through a [base refresh](2026-12-30-native-review.md#when-the-target-branch-moves) first.
4. **Send** one at a time per target through `mergePullRequest` with `expectedHeadOid`. That pins the head, not the base. The app doesn't promise more than GitHub enforces.
5. **Confirm** that it says merged, record L, close only the matching job.
6. **Afterwards** the bot is told and the existing clean-up runs. A regression found later is linked to the merge and shown. Shared history is never reverted silently.

The queue is saved. Your own merges on GitHub are respected and only move the base. A held item never blocks an unrelated one.

## S15 · Exact commit, one change at a time

On a disposable remote or a target approved for this, without any release or deployment behind it.

```mermaid
flowchart TD
    Q[Eligible changes] --> B[Pick one, or a batch]
    B --> T[Read T, build I]
    T --> V[CI on exactly I]
    V -->|Failed| F[Classify, isolate]
    F --> Q
    V -->|Passed| G[Check evidence and permission again]
    G -->|Changed| Q
    G -->|Current| W[Move target from T to I, only if it is still T]
    W --> C[Ask the host what happened]
    C -->|Confirmed| L[Landed]
    C -->|Unclear| H[Reconcile before anything else]
```

**One writer** is one active service with the right to change one repository's target. Builders, reviewers and tests have none. A lock inside the app is enough for one process. It doesn't bind a second computer or somebody's own push.

- **Build.** Fetch T. Check every head and what it depends on. Combine in a disposable checkout with the recorded method and order; don't replay shared ancestors twice. A conflict goes back to its builder and makes a new, reviewed candidate. The writer never solves one. Kept: order, which source became which commit, parents, tree and I.
- **Test.** I is made available through an approved temporary ref or an isolated runner. A push to such a branch doesn't start today's CI. The expected jobs, platforms and artifacts are fixed beforehand, and a test ref can't start a deployment. Every required check and combined review reports on I. A pass of the batch doesn't replace what each job needs.
- **Write.** Check generations, rights, approvals, holds, lease and target once more. I must follow T directly. The host has to refuse the write if the target isn't T any more. Locally `git update-ref` with an old value shows the principle, for a local ref only. Without such a condition on the remote, direct mode stays off. Never an unconditional force.
- **Recover.** The intent is saved first. If the answer is lost, the result is unknown: ask the host whether it happened. If the target is still T and nothing is pending, try again with current rights and evidence. If it moved, build again. A writer that lost its lease must not be able to write with an old request. That needs one authoritative service or a check at the write itself.

## S16 · Batches and finding the culprit

**Choosing.** Per repository and full target ref, dependencies first, then oldest. Only changes whose policy, approvals, scope and runners fit together. Overlapping, sensitive or very expensive ones go alone. There is a largest size (2–5 *proposed*) and a longest wait.

**Classify first.** A dead runner, a missing system or a broken setup isn't a reason to split. The same failure has to be reproduced on a known good base.

Example with eight independent changes, number 6 broken:

| Round | Tested | Result |
| --- | --- | --- |
| Start | 1–8 | Fails, reproducibly |
| 1 | 1–4, 5–8 | The second half fails |
| 2 | 5–6, 7–8 | 5–6 fails |
| 3 | 5, 6 | 6 fails; its builder gets the evidence |
| End | 1–5, 7–8 | A **new** combined commit with a full check |

For one independent fault this takes about `ceil(log2 N)` rounds; the number of runs is higher. If both halves fail, follow both within the budget. If both pass and only the whole fails, keep that combination and shrink it. They are never landed separately on the hope that together they are fine. Changes that depend on each other stay together. Splitting stops when it explains nothing more.

**What batches save.** With 20 ready changes and three minutes per run: singly 20 runs and 60 minutes; in fives 4 runs and 12 minutes. That is integration only. The twenty reviews remain, and big batches wait longer, conflict more and are repeated more. So: small, with a time limit, and smaller when failures grow.

## Records

| Record | Holds | Rule |
| --- | --- | --- |
| `QueueItem` | Repository, target, candidate, what it needs first, priority, time, hold, state | One per current intent |
| `Batch` | Target, T, ordered members, I, expected checks, writer generation, result | Another base, order or member is another batch |
| `Operation` | As in the overview, with expected old value and host receipt | Saved before the effect |

They are added to the companion file as its next version, with the same downgrade test.

## Acceptance

| ID | Try | Expected | Slice |
| --- | --- | --- | --- |
| N20 | Queue three pull requests for one target, hold the second, restart in between | One, then three; each sent once; the second waits with its reason | S14 |
| N21 | Merge by hand on GitHub while one is being prepared | A base refresh, no error, no double merge | S14 |
| Q01 | Two writers, one target | One update. The outdated one can't move the branch | S15 |
| Q02 | Move the target during CI | Built and tested again. The old pass counts for nothing | S15 |
| Q03 | The host accepts, the answer is lost | The real result is found. No second update, no false failure | S14, S15 |
| Q04 | A green pull request head, but another combined commit | No exact claim; the right evidence is asked for | S15 |
| Q05 | One broken change among eight | Found within the expected rounds; the rest is tested again as a whole | S16 |
| Q06 | Both halves pass, together they fail | The combination is kept, nothing lands alone, the smallest known set is shown | S16 |

## S26 · Direct integration on a real branch

Not before S15 and S16 passed, S19's model found the planted faults, and the numbers show a gain. **Needs the owner's own approval**, for one named repository and branch, with who may write, how the host enforces it, which records replace the pull request, and how to switch it off. `master` and anything that starts a release stay excluded. *Recommendation:* keep pull requests on `develop` unless waiting for merges is measured to be the bottleneck. The [plan for `develop`](2027-01-01-direct-integration.md) measured it: not now.
