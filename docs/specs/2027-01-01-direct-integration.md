# Direct integration on `develop`

Status: plan only, nothing built or changed · 1 January 2027 · slice S26 of [Native background review](2026-12-30-native-review.md) · builds on the [integration queue](2026-12-30-integration-queue.md)

Landing a tested change on `develop` without a pull request: what it takes, what it saves, and whether to do it.

## Recommendation: not now

1. **It saves about a minute per change, and often costs ten.** The waiting is the tests, and direct landing needs the same tests. It also has to repeat them whenever `develop` moved, which happened to 30 of the last 64 pull requests. Today they are not repeated.
2. **It needs a new key that can write to `develop` without a pull request**, in a public repository, and a second set of records for what a pull request gives for free.
3. **There is a cheaper gain.** Splitting the slowest check into two saves an estimated 3 to 4 minutes on most changes, with no new rights.

It can be built safely: GitHub can enforce more of it than S15 assumed. So this is "not now" and not "never". [When to look again](#8-compared-with-the-alternatives) is below.

## What was measured

From GitHub's own records, read on 1 January 2027. Times are medians.

| What | Result |
| --- | --- |
| Pull requests merged into `develop` since 31 December | 64 in about 32 hours |
| Their last round of checks | 9.9 minutes |
| From green to merged | 1.1 minutes |
| `develop` moved between the start of that round and the merge | 30 of 64 |
| The bots test on Windows, in the 41 of the last 60 that ran it | 8.8 of the job's roughly 10 minutes |
| How much later that job ended than the next required check | 3.9 minutes |
| Full run after a push to `develop`, when it passed | 18.5 minutes |
| The last 100 of those full runs | 46 passed, 26 failed, 28 were replaced by a newer one |

Not measured: how many of the 26 failures were real, and how many came from two changes that only clash together.

### What direct landing would change

Estimates, from the numbers above.

| | Today | Direct, one at a time | Direct, batches of 3 |
| --- | --- | --- | --- |
| Tests before landing | 10 min | 10 min | 10 min, plus waiting for the others |
| After green | 1 min | about 1 min to start the writer | the same |
| `develop` moved meanwhile | nothing happens | build and test again, 10 min | the same, for all three |
| Most landings per hour | no fixed limit, tests run side by side | about 5 | about 15 |
| Test runs for 3 good changes | 3 | 3 | 1 |
| One of them is broken | only that one waits | only that one waits | several more runs to find it |

So batches save test runs and not waiting. The repository is public, and GitHub's standard runners are [free there](https://docs.github.com/en/billing/concepts/product-billing/github-actions), so fewer runs are worth little.

What it would really add is **certainty**: the commit that lands is the one that was tested. Today two green changes can break each other, and the full run on `develop` finds it afterwards.

## How it would work

```mermaid
flowchart TD
    J[Reviewed job branch at H] --> P[Writer builds I from T and H]
    P --> R[Test ref points to I]
    R --> C[Three required checks run on I]
    C -->|failed| B[Back to the builder]
    C -->|passed| A[App asks again: approval, hold, stop]
    A --> W[Writer moves develop from T to I and adds the record, both or neither]
    W -->|refused, develop moved| P
    W -->|no answer| L[Look up what happened]
    W -->|done| D[Landed]
```

T, H, I and X mean the same as in the [integration queue](2026-12-30-integration-queue.md#why-the-exact-commit-matters).

## 1. Who may write

**Recommendation: one GitHub App of its own, used only inside one GitHub workflow.** Not your account, not a deploy key, and no key on a computer.

| Identity | Why, or why not |
| --- | --- |
| Your account or your role | Every agent works with your login, so every agent could then push to `develop`. No. |
| Deploy key | It [never expires](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys), can do a lot, and the rules can only let in *all* deploy keys and not one of them. No. |
| GitHub App, key in the desktop app | Programs of the same Windows user can read what the system keychain protects, and agents are such programs. No. |
| **GitHub App, key in a protected environment on GitHub** | Only a workflow started from `develop` gets the key, and it makes [tokens that end after an hour](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation). **Yes.** |

- **What the App gets:** this one repository, and the permission *Contents: write*. Not *Workflows*, *Actions* or *Administration*.
- **What it can't do:** write to `master` or create a `v*` tag (the rules there don't let it in), change rules, or delete or rewrite `develop`.
- **What it could do:** change other branches that have no rules. GitHub can't limit an App's token to one branch. Only the workflow's own code does that.
- **How the workflow works:** the app starts it with T, H and the job. It runs no code from the change. It only combines commits, reads checks and moves refs. `develop` is written into it, so nobody can name another branch.
- **A second computer or a stale writer:** every landing and every take-over adds an entry to a record branch, and a request names the newest entry it knows. The write goes through only if that is still the newest one. Taking over, or **Stop**, adds an entry and so makes every older request void. GitHub also runs [one such workflow at a time](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency).

**What this doesn't stop:** anybody who holds your login, an agent included, can start the workflow and claim a review that never happened. Today the same login can merge any green pull request. The difference is that a pull request is easy to see. A click of yours per landing helps against mistakes, but not against somebody with your login.

## 2. How GitHub enforces it

Found on 1 January 2027:

| Rule set | Covers | May be bypassed by |
| --- | --- | --- |
| `default require PR` | `develop`: pull request, no deletion, no force push | Nobody |
| `develop requires the fast CI gate` | `develop`: the three checks, not strict | Nobody |

A bypass always counts for a [whole rule set](https://docs.github.com/en/rest/repos/rules), never for one rule. Letting the App into `default require PR` as it is would also let it delete and force-push `develop`. So:

1. **Add** a rule set with only the pull request rule for `develop`, same values, and let only the App bypass it (mode *always*).
2. **Then** take that rule out of `default require PR`. Deletion and force push stay there, with no bypass. In this order `develop` is never without the rule.
3. **Leave** the rule set with the three checks as it is, with no bypass.
4. **Add** a rule set for `vocs-land/**` (test refs and the record branch): only the App may create, change or delete them.

Point 3 is the strong part. GitHub says of required checks: "commits must first be [pushed to another ref where the checks pass](https://docs.github.com/en/rest/repos/rules)". So GitHub itself refuses I if the three checks didn't pass on exactly I.

**Can GitHub refuse the write when `develop` moved? Yes, in two ways.**

- *By the rule against force pushes.* I follows T directly. If anything else landed, I no longer follows the tip, and a [normal update is refused](https://docs.github.com/en/rest/git/refs). The REST call has no field for the expected old value.
- *By comparing.* GraphQL's [`updateRefs`](https://docs.github.com/en/graphql/reference/git) takes `beforeOid`, "the value this ref needs to point to before the update", for several refs at once. If one is refused, none is changed. That moves `develop` and the record branch in one step, which S15 left open for a real host. `git push --atomic` with an [explicit `--force-with-lease`](https://git-scm.com/docs/git-push) is the second choice.

**What the others lose:** nothing in the rules. Everybody else still needs a pull request and the three checks. What is lost is the plain sentence "nothing reaches `develop` without a pull request".

**Personal account.** Roles, Apps, single users and deploy keys can be on a bypass list. Teams and organisation admins don't exist there. The older branch protection is no help: its push limits and bypass lists are [for organisations only](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches). GitHub excludes only organisation admins by name, so that an App works here is our reading and has to be tried. A trial mode for rules exists only on GitHub Enterprise.

## 3. How CI tests exactly the commit that lands

**Recommendation: a push to `vocs-land/test/<id>`, with the same checks a pull request gets.**

Adding that branch name to `ci.yml` alone would be **dangerous**. Every run that isn't a pull request takes the other path today:

- *Windows Builder lifecycle* is skipped, and GitHub [counts skipped as passed](https://docs.github.com/en/pull-requests/reference/status-checks).
- *Windows bots E2E* only prints a line and passes.
- The browser tests run, but they are not among the three required checks.

All three would be green without the Windows tests having run. What has to change:

| Where | Change |
| --- | --- |
| `ci.yml` | Start on pushes to `vocs-land/test/**`. Replace the condition "pull request to `develop`", which is there 20 times, by one that also covers test refs. Take T as the base and I as the head |
| `check-pr-text.mjs` | Check the commit message, since there is no description |
| `tests/ci-workflow.test.ts`, `matrix-check.mjs` | Know the third kind of run |
| `engine-core.yml`, `graphify-bundle.yml` | They start only for pull requests. Add test refs, or leave their files out of direct landing. The first is better, since the engine check covers all of `src/main` |

- **The writer pushes with the App's token**, because a push with the workflow's own token [starts no CI](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow).
- **Never start it by hand.** Checks from `workflow_dispatch` [don't count](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks) as required checks, and the release gate does accept such a run.
- **X** is what the runner checked out. The writer compares it with I. A failed check that passes on a second try doesn't count, as in S15.
- **Cost:** one run per candidate, about 30 minutes of machine time when the bots test runs (measured), and as much again each time `develop` moves. The test ref is deleted afterwards.

**A test ref can't start a release.** Installers and the relay start only from `v*` tags or by hand, the release bot only from `master`. The release gate also wants the commit on `master` with a CI run from there or by hand. The App can't create a `v*` tag.

**The full run after a push to `develop` stays.** It adds all offline tests, all browser tests on Windows, the Windows recovery tests and the packaged app. Of its 26 recent failures, 18 were in the browser tests alone, which a pull request mostly doesn't run. Direct landing doesn't change that: "exact" means the three checks passed on I, not that everything did. Running the full set before landing would take about 18 minutes instead of 10.

## 4. Which records replace the pull request

**Recommendation: a public record in Git for the facts, and the app's own file for the conversation.**

| A pull request gives | Instead | Where | Public |
| --- | --- | --- | --- |
| Title and description | The commit message, with the same fields: Task, Done, Files, Verification | The commit | Yes |
| What was reviewed | T, H, I and the list of files | Record branch `vocs-land/records`, one entry per landing | Yes |
| By whom | The kind of reviewer (defects, criteria, verifier), its model family, the result and how many findings are open. No prompts, no accounts | Record branch | Yes |
| Checks | Name, run, commit it ran on, result | Record branch. GitHub's own logs expire | Yes |
| Decisions | Who cleared it (you, or your standing setting), for which commit, and when | Record branch | Yes |
| From commit to job | An id without meaning in the commit message and in the record | The app finds the job by it | The id, yes |
| Discussion | The job's conversation | The app's companion file, on your computer | No |
| The reviewed commit | The record's commit points to H, so GitHub keeps it after the branch is gone | Record branch | Yes |

- The record is written in the same step as the landing, so neither exists without the other.
- Before anything is published, the same check for secrets and local paths runs as for a pull request.
- **Lost for good:** one public place where others can comment before it lands, a notice to those who follow the repository, and the list of merged pull requests. Comments on the commit remain possible, afterwards.

## 5. Switching it off, and undoing a landing

Four switches, from light to hard:

| Switch | Who | Effect |
| --- | --- | --- |
| **Stop** in the app, or the setting | You | No new request. An entry on the record branch voids those on their way |
| Disable the workflow and cancel its run | You or the app | Nothing starts. [Disabling alone](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows) doesn't end a run |
| Take the App off the bypass list | You | GitHub refuses its next write. This is the one that counts |
| Suspend the App and delete its key | You | The identity is gone. GitHub doesn't say how fast a token that is out already ends |

**Work in flight.** What was sent is looked up: if I is on `develop`, it landed, otherwise it is void. Nothing is sent again. What was only tested keeps its branch and goes on as an ordinary pull request. So the way back is always today's way.

**A bad landing** is undone by a new commit that reverses it, through a pull request with the three checks. In a batch each change is its own commit, so one can be reversed alone. If that conflicts, a builder gets it. `develop` is never rewritten, and nothing is reversed without you, as in S14.

## 6. What stays excluded

These always go through a pull request:

- `master`, ship, release and sync-back changes, tags, versions and the changelog
- `.vstack/`, `.github/`, `AGENTS.md`, `CLAUDE.md`, and the scripts that decide which tests run
- Permission gating, sign-in, pairing, secrets, the relay, and the code of the writer itself
- New or updated dependencies, and deleted or weakened tests
- Anything by somebody else: forks, other people's branches, Dependabot
- Redesigns, and whatever you hold

The workflow checks the paths itself and refuses on a match. Paths can't catch everything, for example permission code in a new file. So the reviewer also has to name it, and **in doubt it is a pull request**. That the App may not change workflow files should be a second barrier. GitHub's documentation doesn't say that it refuses such a push, so this has to be tried.

## 7. Stages

Only if you decide to go. Each stage needs its own yes. Size is in pull requests, not in time.

| Stage | What | Way back | Size |
| --- | --- | --- | --- |
| **0. Try the host** | A throwaway public repository with the same rules, an App and a tiny CI. Shows that GitHub does what section 2 says | Delete it | 1, small |
| **1. Test only** | Test refs and the changed CI here. I is built and tested beside the normal pull request, and nothing lands | Revert one pull request, delete the refs | 2, medium |
| **2. First real landing** | One change at a time, each with your click | The switches in section 5 | 2 to 3, large |
| **3. On its own** | One at a time, by your standing setting, after 20 clean landings (*proposed*) | Back to stage 2 | 1, small |
| **4. Batches** | 2 to 5 together | Size back to 1 | 1, medium |

Stage 2 also has to close what S15 and S16 left open. The writer so far takes only a disposable local repository, so it needs a second kind of host. S14's queue has to put pull requests and direct landings for one branch in **one** order, and its entries require a pull request's address today.

### The smallest first slice

Stage 0. It answers the open questions for little work and touches nothing here. The same tests are repeated on `develop` in stage 2, with a harmless change to a document. Broken changes are only ever put on test refs, so they never reach `develop`.

| ID | On the real host | Expected |
| --- | --- | --- |
| N27 | Switch it off after the request went out, and once before | The first is looked up, the second never goes. Nothing new is sent |
| Q01 | Two computers ask for the same T | One landing. The other is refused, also when its request arrives late |
| Q02 | Merge a pull request while I is being tested | The write is refused. Built and tested again on the new T |
| Q03 | Drop the answer after GitHub accepted | Found on `develop`. No second write |
| Q04 | H is green, I has no checks or a failed one | **GitHub** refuses, not only the app |
| Q05 | One broken change among eight, on test refs (stage 4) | It is found, and the rest is tested again as a whole |
| Q06 | Two changes that only fail together, on test refs (stage 4) | Neither lands. The pair is shown |
| New | The App tries `master`, a `v*` tag, a workflow file, a force push and a deletion | All five refused by GitHub |
| New | A test ref whose Windows tests were skipped | It doesn't count as passed |

### What you would have to approve

1. This direction at all, for this repository and `develop` only.
2. Stage 0: a throwaway public repository and a GitHub App.
3. The App here, its permission, and the environment that holds its key.
4. The changes to `ci.yml` and the new landing workflow.
5. The changes to the rule sets in section 2. You make them yourself.
6. A change to `AGENTS.md`, `.vstack/merge.md` and `docs/RELEASING.md`, which all require a pull request today.
7. What becomes public in the records.
8. Each landing in stage 2, then stage 3, then stage 4.

## 8. Compared with the alternatives

| | Direct landing | (a) Leave it out | (b) Faster slowest check |
| --- | --- | --- | --- |
| Waiting | About a minute less, or ten more if `develop` moved | As now | An estimated 3 to 4 minutes less when the bots test runs (41 of 60) |
| Lands what was tested | Yes | No. Clashes show up after the merge | No |
| New rights or keys | One App that may skip pull requests | None | None |
| Records | To be built | There | There |
| Work | 7 to 8 pull requests | None | 1, small to medium |
| Way back | Switches and a rule change | – | Revert |

**About (b).** The bots test is one file with 31 tests, and CI splits only by file. Two files on two machines would take about 6 minutes each instead of 10. After that the other checks are the slowest, so more machines bring little. The required check keeps its name and passes only if both halves passed, as the other split tests do. It would also shorten the full run on `develop`, where the slowest part takes about 16 minutes.

**If clashes are the worry,** there is a cheaper step than direct landing: bring a pull request up to date and test it again only when what landed meanwhile touches the same files. S14 can already bring a pull request up to date.

**Look again when one of these is true** (*proposed*):

- Over two weeks, the middle wait from green to merged is above 5 minutes, without holds and questions.
- Two or more failures on `develop` in a month came from changes that only clash together.
- GitHub's pull requests themselves become the problem, for example through limits or outages.

## Open decisions

| # | Decision | Recommended |
| --- | --- | --- |
| D1 | Build direct landing? | **Not now.** Keep pull requests on `develop` and keep this plan |
| D2 | Split the bots test instead? | **Yes**, as its own small change |
| D3 | Count how often two merged changes only fail together? | **Yes.** It is the one number that could change D1. At first, a line in the tracking issue when a failure is explained |
| D4 | Try stage 0 anyway, to know whether GitHub does what it says? | **No**, not before D1 changes. Rules and limits may differ by then |
| D5 | If it is ever built: a GitHub App with its key on GitHub, and your click per landing at first? | **Yes** |

## Not verified

Nothing was tried on GitHub, since this plan changes nothing. Open until stage 0:

- That an App can bypass a rule set in a repository of a personal account.
- That `updateRefs` follows the rule sets like a push does. Its page shows no sign of a preview, but doesn't say that it is final either.
- That GitHub refuses a push with changed workflow files from an App without that permission.
- How soon a suspended App's token stops working.
