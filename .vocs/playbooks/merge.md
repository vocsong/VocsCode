# Merge policy — Vocs Code

- **Base branch:** `develop` for ordinary integration PRs; use your own agent branch (`<agent>/<slug>`).
- **Before push:** Apply the [local lint requirement](../../docs/TESTING.md#verification-tiers),
  including for follow-up fixes.
- **Title:** Follow the [Conventional Commits rules](../../docs/RELEASING.md#conventions-that-feed-the-bot).
- **PR body:** Follow [Report tight](../../AGENTS.md#report-tight); put the verdict line and
  evidence in **Verification**. If required proof is missing, open or keep the PR as a draft
  (`gh pr create --draft`); mark it ready only after verifying the final patch.
- **Method:** Use the head-matched squash command in the integration PR rules below (add
  `--subject "<conventional title>"` if needed). From a worktree, delete the remote branch separately after the merge is confirmed,
  rather than relying on `--delete-branch`.

## Policy: auto

Follow the [integration PR rules](../../docs/RELEASING.md#merging-integration-prs), including human
holds and the CI recovery loop. Apply `vmerge`'s verdict and review checks as evidence for that
policy; re-enter verification and review for CI fixes, then return to the check watch on the new head.

Ship, release-bot, and sync-back PRs are outside `vmerge`; follow
[Shipping a release](../../docs/RELEASING.md#shipping-a-release).
