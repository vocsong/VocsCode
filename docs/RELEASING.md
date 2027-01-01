# Releasing

How a merged change becomes an installable installer on the [Releases page](https://github.com/vocsong/VocsCode/releases).

## Branch model

Ordinary PRs land on `develop` squash-merged. Release sync-back is the [rebase exception](#shipping-a-release).

The branch rulesets require `typecheck · test · build (ubuntu)` on `develop` and `master`, plus `Windows Builder lifecycle (offline)` and `Windows bots E2E (offline)` on `develop`, and `e2e, no provider credit (windows)`, `Windows ownership and recovery (offline)` and `Windows packaged-app smoke (offline)` on `master`. `tests/ci-workflow.test.ts` ties these names to `ci.yml`. On a document-only `develop` PR the Ubuntu check covers only the [PR text and link checks](TESTING.md#verification-tiers); the two Windows checks still report, as "not applicable".

A branch doesn't have to be up to date with `develop` before merging: otherwise every merge would make all other open PRs run 15 to 20 minutes of checks again. If two merged changes clash, the full run on `develop` shows it (the `develop release-tier failing` issue), and the fix goes in as the next PR.

## Merging integration PRs

Agents merge ordinary PRs into `develop` by default once the bar in [AGENTS.md](../AGENTS.md) and the [develop checklist](../.vstack/merge.md#develop-checklist) is met, whether or not a skill loaded. Use the policy already on the target branch. This exception never applies to `master`, ship, release-bot or sync-back PRs.

Leave the PR open and explain why if required proof is missing without a valid [owner waiver](#owner-waiver-for-manual-live-checks), an ambiguity still needs the owner's decision, the change touches permission gating or secrets handling, the change is destructive, a redesign still needs visual approval, or the user asked for a hold.
Owner sign-off clears the applicable human hold; it doesn't turn missing proof into a pass.

### Owner waiver for manual live checks

Only the unrun provider checks named in the [develop checklist](../.vstack/merge.md#develop-checklist) are advisory for ordinary `develop` PRs. No waiver is needed for those. If another rule explicitly requires a manual live check for `develop`, the repository owner may waive that named check when unrun or blocked, never when failed. The owner must post the waiver as a GitHub comment on the PR with the full PR head SHA, each waived check by name, why the checks could not be run, and what risk the owner accepts. Verify the comment author and SHA before relying on it. Any new head requires a new owner comment.

Keep the verification verdict `INCONCLUSIVE` and list the unrun or blocked checks with a link to the waiver comment in the PR's **Verification** section. The waiver clears only those checks as merge blockers; it is not passing evidence and does not bypass required CI, offline checks, reviews, branch protection, or any other hold.

Use the policy on the target base branch.

### Follow required CI through to merge

For ordinary integration PRs, keep ownership while required checks are pending (`gh pr checks <n> --watch`). Don't add `--required` to the watch: `typecheck · test · build (ubuntu)` appears only after its parts finish, so that watch can end before it. Confirm all three required checks are listed as passed.

A red check is a recovery step, not a reason by itself to hand the PR back:

1. Confirm the PR head and read the failed job's logs. Resolve in-scope conflicts or blocking review feedback first if present.
2. If the PR caused the failure, fix it on the same branch, refresh local verification and review for the changed patch (including lint before pushing code/tooling fixes), and push. Watch the new head's checks; don't rerun the old commit or reuse its green results.
3. For a plausible flake or infrastructure failure on the current head, rerun failed jobs once and keep watching. Record a passing retry in the PR. If it fails again, diagnose it as a real failure; don't keep rerunning unchanged jobs.
4. Continue without waiting for the user while there's an in-scope fix or allowed retry. Stop for a human hold, a failure outside the PR's scope with no safe fix, or a check that can't be run or observed and isn't covered by a valid waiver. Report the check, what was tried, and the remaining blocker.

Once the develop checklist is ready and the rules above are satisfied, use head-matched `gh pr merge --squash --match-head-commit <sha>` and confirm the PR actually says merged. Signed `vstack gate` evidence is advisory on this path; do not change the engine outcome or weaken release gates.

## Conventions that feed the bot

Title rules: `scripts/check-pr-text.mjs`.

Ship PRs and the release PR are merged with **Rebase and merge**, so their commits land on `master`'s first-parent history where release-please parses them. A merge commit collapses a ship under one non-conventional PR title and the bot skips the entire ship.

## Shipping a release

Use [Report tight](../AGENTS.md#report-tight) for ship, release-bot, and sync-back PR descriptions.

Before cutting the ship branch, confirm the full release tier passed on the latest `develop` push. The `develop release-tier failing` issue names the run, red jobs and commit if it didn't. The ship PR runs the full tier again; fix a failure on `develop` and rebuild the ship branch rather than merging red.

1. Cut the ship branch off `master` carrying exactly `develop`'s new commits (not `develop` itself), open the ship PR from it, and rebase-merge it:

   ```bash
   git fetch origin
   # the sync-back lands the previous release commit on develop, so everything after it is new work
   boundary=$(git log --format=%H --grep '^chore(master): release' -1 origin/develop)
   git checkout -b <agent>/ship-vX.Y.Z origin/develop
   git rebase --onto origin/master "$boundary"
   git diff origin/develop HEAD --stat   # must be empty: the ship carries develop unchanged
   git push -u origin <agent>/ship-vX.Y.Z
   gh pr create --base master --head <agent>/ship-vX.Y.Z --title "chore: ship develop to master for the next release"
   gh pr merge --rebase
   ```

2. release-please runs on that push and prepares the release commit on `release-please--branches--master--components--vocs-code`. It cannot open the PR itself, so open it by hand — title `chore(master): release X.Y.Z`, include the new `CHANGELOG.md` section from the bot's branch under **Done** — and rebase-merge it once the required checks have passed.
3. Push the tag from `master`, then create an **empty draft** attached to that tag. Do not publish the draft in the GitHub UI; `release.yml` does that.

   ```bash
   git tag vX.Y.Z origin/master && git push origin vX.Y.Z
   gh release create vX.Y.Z --draft --verify-tag --title vX.Y.Z --notes-file <the new CHANGELOG section>
   gh release view vX.Y.Z --json tagName,isDraft
   ```

   Confirm `tagName` is `vX.Y.Z` and `isDraft` is `true` while the build runs. For a prerelease, add `--prerelease` when creating the draft.

   Approve the `deploy-relay` run in the `relay-production` environment when the installers are on the release page, then run the live checklist and the deployed smoke (see [relay/README.md](../relay/README.md#deploy-and-recovery)).
4. Sync back: cherry-pick the release commit onto a branch off `develop` and rebase-merge that PR. The empty diff is what proves the sync carried exactly that commit.

   ```bash
   git checkout -b <agent>/sync-vX.Y.Z origin/develop
   git cherry-pick <release commit on master>   # no -x: keep the bot's message and authorship
   git diff origin/master HEAD --stat           # must be empty
   git push -u origin <agent>/sync-vX.Y.Z
   gh pr create --base develop --head <agent>/sync-vX.Y.Z --title "chore: sync the vX.Y.Z release commit into develop"
   gh pr merge --rebase
   ```

## Publication recovery

Publication is owned by `.github/workflows/release.yml` and `scripts/publish-release.mjs`.

- **Build or upload interrupted:** leave the draft hidden, fix the transient problem and re-run failed jobs in the same run.
- **Bundles expired:** an authorized replacement run rebuilds every platform. Dispatch from the
  existing release tag with the same tag as input: `gh workflow run release.yml --ref vX.Y.Z -f tag=vX.Y.Z`.
  The event, workflow and verified build must name the same commit for provenance.
- **Draft missing:** create the empty draft as above, then rerun the publisher's failed job.
- **Publisher reports an `untagged-…` draft:** with no publisher running for this tag, use
  `gh release list --json name,tagName,isDraft` to identify the single intended draft. Inspect the
  draft in GitHub Releases to confirm it has no uploaded assets. Confirm the release tag still
  points to the verified commit, then attach it with
  `gh release edit <draft-tag> --tag vX.Y.Z --verify-tag --draft` and rerun the failed publish job.
  This reattaches an existing tag; it does not create or move the Git tag. If either identity is
  uncertain, stop rather than editing a release.
- **Tag moved / wrong provenance / invalid bundle:** stop. Do not remove or rewrite the provenance marker, re-tag a public version, or bypass the exact-master-CI gate. Fix the source and cut a new version.
- Keep the hidden `vocs-release-provenance` marker when editing release notes.
- Do not upload/delete assets or publish a draft manually while the workflow owns it. Tag protection and single-writer discipline remain required.
- Before the next production release, qualify in an explicitly authorized disposable repository: real Windows/macOS/Linux installer production, artifact transfers and failed-leg reruns, a hidden interrupted draft/resume, final complete-set publication, an identical public rerun, a changed/missing public-asset refusal, and a real attestation verification and refusal after changing local bytes. Never use a production release to qualify repairs.

## Release tag gate

Implemented in `.github/workflows/verify-release-tag.yml`.

Limits: a tag workflow runs the workflow file from the tagged commit (and a dispatch the file from the dispatched ref), so the gate protects releases cut from reviewed code but cannot stop someone with write access who tags or dispatches a commit whose workflow drops it. The protected `relay-production` environment's approval remains the human check on the relay.

## Pinned actions

To update a pin, resolve the new tag to its commit and replace both the SHA and the trailing version comment, in every workflow that uses the action:

```bash
gh api repos/actions/checkout/git/ref/tags/v4.4.0 --jq '.object.type + " " + .object.sha'
# "tag <sha>" is an annotated tag: peel it to the commit
gh api repos/actions/checkout/git/tags/<sha> --jq '.object.type + " " + .object.sha'
```

Keep the same major version unless the upgrade is the point of the change, and read the release notes between the two versions before bumping.

## Build provenance

To verify a downloaded asset against the exact release commit (replace the example filename/version and SHA):

```bash
gh attestation verify Vocs-Code-X.Y.Z-win-x64.exe --repo vocsong/VocsCode \
  --signer-workflow vocsong/VocsCode/.github/workflows/release.yml \
  --source-digest <release-commit-sha> --signer-digest <release-commit-sha> \
  --source-ref refs/tags/vX.Y.Z --deny-self-hosted-runners
```

## In-app auto-update

Implemented in `src/main/updater.ts` and `src/main/updater-electron.ts`. macOS installation from the updater is best-effort with the current ad-hoc signature.
