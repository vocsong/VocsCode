# Merge policy — Vocs Code

- **Base branch:** `develop`, from your own agent branch. Titles, the PR body and holds follow [AGENTS.md](../AGENTS.md#report-tight) and the [integration PR rules](../docs/RELEASING.md#merging-integration-prs). Keep the PR a draft while required proof is missing.
- **Verification:** run `vstack verify` / `vstack gate` against `.vstack/policy.json` (on the protected `origin/develop` base) and record the exact outcome, check results, and hosted CI status in **Verification**.
- **Hosted CI:** `.github/workflows/ci.yml` (`typecheck · test · build (ubuntu)` is required on `develop` PRs; dispatch `ci.yml` on demand when `hostedCi.level` is `suggested` or `required` and wait for green at the verified head).
- **Method:** `gh pr merge <n> --squash --match-head-commit <sha> --subject "<conventional title>"` on the reviewed head.
- **Waiver:** a valid [owner waiver](../docs/RELEASING.md#owner-waiver-for-manual-live-checks) lifts `vmerge`'s `INCONCLUSIVE` hold only for the named manual live checks. The verdict stays `INCONCLUSIVE`; link the waiver comment in **Verification**.
- **Always hold:** any loosening or unknown verification change (removing or weakening checks, rules, or hooks), changes to `.vstack/policy.json`, permission gating, secrets handling, or release workflows.
- **After merge:** from a worktree, delete the remote branch separately once the merge is confirmed.

## Policy: auto

Merge once the integration PR rules, independent verification, clean review, and required CI are met on the head being merged. Ship, release-bot and sync-back PRs are outside `vmerge`: follow [Shipping a release](../docs/RELEASING.md#shipping-a-release).
