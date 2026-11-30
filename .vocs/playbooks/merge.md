# Merge policy — Vocs Code

- **Base branch:** `develop` for ordinary integration PRs; use your own agent branch (`<agent>/<slug>`).
- **Before push:** Apply the [local lint requirement](../../docs/TESTING.md#verification-tiers),
  including for follow-up fixes.
- **Title:** Follow the [Conventional Commits rules](../../docs/RELEASING.md#conventions-that-feed-the-bot).
- **PR body:** Follow [Report tight](../../AGENTS.md#report-tight); put the verdict line and
  evidence in **Verification**. If required proof is missing, open or keep the PR as a draft
  (`gh pr create --draft`); mark it ready only after verifying the final patch.
- **Readiness:** Run `node scripts/pr-readiness.mjs check` for the report-only pilot; see the
  [header](../../scripts/pr-readiness.mjs) for inputs. It does not change branch protection or
  substitute for human approvals, review, or required GitHub checks.
- **Method:** After meeting the integration PR rules below, use `node scripts/pr-readiness.mjs merge`
  with `--expect-head <sha>` for the verified and reviewed head. It wraps head-matched squash and
  reads back PR state. From a worktree, delete the remote branch separately after confirming the merge.

## Policy: auto

Follow the [integration PR rules](../../docs/RELEASING.md#merging-integration-prs), including human
holds and the CI recovery loop. Apply `vmerge`'s verdict and review checks as evidence for that
policy; re-enter verification and review for CI fixes, then return to the check watch on the new head.

Ship, release-bot, and sync-back PRs are outside `vmerge`; follow
[Shipping a release](../../docs/RELEASING.md#shipping-a-release).
