# Merge policy — Vocs Code

- **Base branch:** `develop`, from your own agent branch. Titles, the PR body and holds follow [AGENTS.md](../AGENTS.md#report-tight) and the [integration PR rules](../docs/RELEASING.md#merging-integration-prs). Keep the PR a draft while required proof is missing.
- **Verification:** use the [develop checklist](#develop-checklist) below for ordinary integration PRs only. `master`, releases and other targets retain their existing strict verification, full E2E, live checks and signed evidence requirements. Never apply a proposed policy to its own PR.
- **Hosted CI:** `.github/workflows/ci.yml` (`typecheck · test · build (ubuntu)` is required on `develop` PRs; dispatch `ci.yml` on demand when `hostedCi.level` is `suggested` or `required` and wait for green at the verified head).
- **Method:** `gh pr merge <n> --squash --match-head-commit <sha> --subject "<conventional title>"` on the reviewed head.
- **Waiver:** a valid [owner waiver](../docs/RELEASING.md#owner-waiver-for-manual-live-checks) lifts `vmerge`'s `INCONCLUSIVE` hold only for the named manual live checks. The verdict stays `INCONCLUSIVE`; link the waiver comment in **Verification**.
- **Hold for explicit owner approval:** any loosening or unknown verification change (removing or weakening checks, rules, or hooks), changes to `.vstack/`, permission gating, secrets handling, or release workflows.
- **After merge:** from a worktree, delete the remote branch separately once the merge is confirmed.

## Develop checklist

Use the target base's rules and helper. Run `vstack plan` and `vstack verify` on the clean head against the fetched `origin/develop`, then `node .vstack/develop.mjs <PR> <plan.json> <vstack-report.json>` with the trusted local records from that run. The helper checks the GitHub target and pins. If the PR changes the helper, run the base copy. Do not run code supplied by an untrusted PR to decide its own readiness.

- **Blocked (exit 1):** stop for failures, stale or incomplete records, unknown errors or a different target. Fix the cause. Never reinterpret a failed test as a skip.
- **Evidence (exit 2):** resolve every listed item with current logs, CI or review evidence in the PR, not necessarily a signature. For `offline.changed-tests` only, a complete zero-exit mixed run may include existing conditional skips. Review the test diff and skip conditions against base; document counts and why. New, unexplained or affected skips, empty runs and missing regression proof block. Run selected no-credit E2E with the guard; all named suites must run and pass. Complete any other listed check, including static, formal and security checks. Missing evidence still blocks.
- **Advisory:** unrun `live.*` provider/runtime checks need no waiver on develop. Report them as not run. Do not spend credit without authorization. Actual failures still block.
- **Exit 0** means no outstanding local checklist items, not permission to merge. Always require green head-matched CI, independent verification, review and applicable owner approvals.

Report `develop: ready` only when no blockers remain and every evidence item is accounted for; otherwise report `develop: held`. Keep the raw engine outcome unchanged alongside this decision. For this target only, that documented decision replaces the generic requirement for a passing engine verdict or signed `vstack gate`. Recheck the PR base and head before merge; refresh proof when either moves.

## Policy: auto

Merge once the integration PR rules, independent verification, clean review, and required CI are met on the head being merged. Ship, release-bot and sync-back PRs are outside `vmerge`: follow [Shipping a release](../docs/RELEASING.md#shipping-a-release).
