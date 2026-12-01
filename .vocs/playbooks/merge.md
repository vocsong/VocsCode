# Merge policy — Vocs Code

- **Base branch:** `develop` for ordinary integration PRs; use your own agent branch (`<agent>/<slug>`).
- **Before push:** Apply the [local lint requirement](../../docs/TESTING.md#verification-tiers),
  including for follow-up fixes.
- **Title:** Follow the [Conventional Commits rules](../../docs/RELEASING.md#conventions-that-feed-the-bot).
- **PR body:** Follow [Report tight](../../AGENTS.md#report-tight); put the verdict line and
  evidence in **Verification**. If required proof is missing, open or keep the PR as a draft
  (`gh pr create --draft`); mark it ready only after verifying the final patch, except for checks
  covered by a valid [owner waiver](../../docs/RELEASING.md#owner-waiver-for-manual-live-checks).
  Keep `INCONCLUSIVE` and link the waiver comment in **Verification**.
- **Readiness (report-only pilot):** Before merging, run `node scripts/pr-readiness.mjs check` (see
  the [header](../../scripts/pr-readiness.mjs) for inputs) and put its result line in the PR's
  **Verification**. `NOT READY` is a finding to resolve or explain, not an automatic block.
  Readiness does not change branch protection or substitute for human approvals, review, or required
  GitHub checks.
- **Method:** Follow RELEASING.md's head-matched squash after meeting the integration PR rules below:
  `gh pr merge <n> --squash --match-head-commit <sha> --subject "<conventional title>"`, using the
  reviewed head that meets those rules. The `node scripts/pr-readiness.mjs merge` helper with
  `--expect-head <sha>` is not required and still refuses `NOT READY`. With a valid waiver, use the
  regular head-matched squash above once all other gates are met. From a worktree, delete the remote branch
  separately after confirming the merge.

## Policy: auto

Follow the [integration PR rules](../../docs/RELEASING.md#merging-integration-prs), including human
holds and the CI recovery loop. Apply `vmerge`'s verdict and review checks as evidence for that
policy; re-enter verification and review for CI fixes, then return to the check watch on the new head.
For this repo, a valid owner waiver overrides `vmerge`'s `INCONCLUSIVE` hold only for the named
manual live checks. The verdict stays `INCONCLUSIVE`; the remaining evidence, review, and waiver
must all apply to the PR head being merged.

Ship, release-bot, and sync-back PRs are outside `vmerge`; follow
[Shipping a release](../../docs/RELEASING.md#shipping-a-release).
