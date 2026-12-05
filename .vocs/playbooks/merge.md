# Merge policy — Vocs Code

- **Base branch:** `develop`, from your own agent branch. Titles, the PR body and holds follow [AGENTS.md](../../AGENTS.md#report-tight) and the [integration PR rules](../../docs/RELEASING.md#merging-integration-prs). Keep the PR a draft while required proof is missing.
- **Readiness:** `node scripts/pr-readiness.mjs check` (inputs in its [header](../../scripts/pr-readiness.mjs)) is report-only. Put its result line in the PR's **Verification** and resolve or explain `NOT READY`.
- **Method:** `gh pr merge <n> --squash --match-head-commit <sha> --subject "<conventional title>"` on the reviewed head. `node scripts/pr-readiness.mjs merge --expect-head <sha>` does the same and refuses `NOT READY`; it is optional.
- **Waiver:** a valid [owner waiver](../../docs/RELEASING.md#owner-waiver-for-manual-live-checks) lifts `vmerge`'s `INCONCLUSIVE` hold only for the named manual live checks. The verdict stays `INCONCLUSIVE`; link the waiver comment in **Verification**.
- **After merge:** from a worktree, delete the remote branch separately once the merge is confirmed.

## Policy: auto

Merge once the integration PR rules are met on the head being merged. Ship, release-bot and sync-back PRs are outside `vmerge`: follow [Shipping a release](../../docs/RELEASING.md#shipping-a-release).
