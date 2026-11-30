# Pull request analytics

Status: shipped to develop · 2026-12-01 (signed off 2026-11-30)

The analytics dashboard says how much an agent cost and did, but nothing about what was delivered.
This adds a **Pull requests** tab, on desktop and code.vocs.io, with delivery numbers for every PR
the owner authored in their Vocs Code project repos: created, merged, closed, open, merge rate, time
to merge, size, review outcome, CI pass rate, and their trends.

## Settled decisions

1. **Source:** every GitHub PR the gh-signed-in user authored, fetched with `gh`, whatever tool
   opened it. PRs are not limited to, or linked with, Vocs Code sessions.
2. **Repo scope:** repos that are Vocs Code projects (sidebar project folders and session project
   folders), resolved to their GitHub remote. Projects without a GitHub remote are skipped.
3. **Shipped = merged:** a PR merged into any branch. The UI says "merged".
4. **Metrics:** created, merged, closed without merging, open now (with drafts), merge rate, a
   created-vs-merged trend, per-repo breakdown, time to merge (median, p90, trend), PR size (lines
   added + deleted, small/medium/large split, size vs time to merge), review outcome, CI pass rate.
5. **Surfaces:** desktop and web. PR records live in the analytics store (`analytics.json`), travel
   in the relay snapshot, and "All computers" deduplicates them by PR URL.
6. **History:** full backfill of each repo on first run (background, paged), then incremental
   refresh of PRs whose `updatedAt` moved.
7. **Placement:** a "Pull requests" tab after Code output, plus a "PRs merged" stat tile with delta
   and sparkline on Overview.
8. **Forks:** each project's GitHub origin, plus its parent repo when origin is a fork.

Defaults:
- Range attribution: created counts by `createdAt`, merged by `mergedAt`, closed by `closedAt`
  (new gh field). "Open now" is current state, not range-bound.
- Merge rate = merged ÷ (merged + closed without merging), over PRs resolved in the range.
- Size buckets on additions + deletions: small ≤ 100, medium ≤ 500, large > 500.
- Review outcome from `reviewDecision`: approved, changes requested, review required, none.
- CI pass rate: share of PRs (merged or closed in range, with any checks) whose final head commit's
  checks passed. No per-commit or first-run history.
- Refresh: on app start (after backfill), when the tab opens and data is older than 5 minutes, and
  on the hourly analytics-sync heartbeat. One refresh at a time; per-repo failures are skipped and
  counted ("Couldn't load 2 repos").
- gh missing or signed out: the tab shows an empty state naming `gh auth login`; nothing else breaks.
- Author identity is whoever gh is signed in as on each computer.
- Charts reuse the existing analytics primitives; no new dependency.

## Behaviour

- B1. With gh signed in and at least one project repo on GitHub, the desktop's Pull requests tab
  shows the tiles and charts in decision 4 for the selected range (7/30/90/all).
- B2. A first run backfills every authored PR in each project repo (origin and fork parent); later
  refreshes fetch only PRs updated since the last successful refresh of that repo. Records persist
  across restarts.
- B3. A PR that changes state (open → merged, draft → ready) updates its single record; no PR is
  counted twice in one computer's data.
- B4. Overview shows a "PRs merged" tile with the change against the previous window and a daily
  sparkline.
- B5. Without gh (or signed out, or no GitHub project), the tab shows the empty state; other tabs and
  analytics sync are unaffected.
- B6. The relay snapshot carries PR records through an allowlist: repo slug (`owner/name`), number,
  URL, title, state, draft flag, created/merged/closed/updated timestamps, additions, deletions,
  review decision and final checks state. No body, labels, comments, author or branch names.
- B7. code.vocs.io shows the same tab. "All computers" merges every computer's records, keeping the
  most recently updated record per PR URL; one computer's view shows only its records.
- B8. An older snapshot without PR parts still assembles and shows the empty state.

## Test seams

- **PR report (pure, shared):** records + range + now → report. Unit tests catch counting,
  attribution by timestamp, merge rate, percentiles, size buckets, CI and review shares. Misses
  fetching.
- **Fetcher/store (main):** gh runner injected. Tests catch backfill vs incremental arguments, fork
  parent lookup, record upsert by URL, persistence round trip, per-repo failure isolation, gh-missing
  state. Persistence is a high-risk area: follow its TESTING.md test shape.
- **Snapshot:** existing snapshot tests extend to the projection allowlist, part partitioning and
  reassembly (with and without PR parts). Relay tests cover the accepted part ids.
- **Combine:** dedupe by URL across computers.
- **UI:** `analytics-dashboard.test.tsx` renders the tab and the Overview tile from a seeded summary.
  E2E (L2): extend `e2e.usage.test.ts` and `e2e.web-dashboard.test.ts` with seeded PR records
  (no live gh), screenshot to `tests/artifacts/`.
- Layers: L0 L1 for every slice; +L2 for S3 and the web part of S2.

## Prior art

- `AnalyticsStore` record/summary/snapshot flow and its tests; `codeOutput` as a precomputed
  report on `AnalyticsSummary`.
- `src/main/git/github.ts` gh JSON parsing (`PR_DETAILS_FIELDS`, `GitPullRequest`), `gh()` exec helper.
- `knownRepoRoots` in the session git-state controller for resolving project folders to git roots.
- Snapshot projection/partition/assemble and `combineSnapshots`; relay `SNAPSHOT_PART_ID`.
- Tabs: `CodeTab` and `ReliabilityTab`; tiles in `tiles.tsx`; charts in `charts.tsx`.

## Slices

| id | slice | depends on | owns | acceptance | layers |
| --- | --- | --- | --- | --- | --- |
| S1 | PR records, fetch, store, report | — | `src/shared/analytics/pull-requests.ts` (new: record type + pure report), `src/shared/analytics/summary.ts` (add `pullRequests`), `src/main/pull-requests.ts` (new fetcher/refresh), `src/main/analytics.ts` (persist records, include report in `summary()`), main wiring (startup, heartbeat hook, IPC to trigger a refresh), `src/shared/ipc.ts`, `src/shared/analytics/combine.ts` (empty report only), `docs/GLOSSARY.md`, new tests | B2 B3 B5 (data side) via unit tests; summary carries a report | L0 L1 |
| S2 | Snapshot, relay and web data path | S1 | `src/shared/analytics/snapshot.ts`, `snapshot-wire.ts`, `combine.ts`, `relay/src/analytics.ts`, `src/web/dashboard/**` data wiring, `docs/WEB-DASHBOARD.md`, snapshot/relay/combine tests, `tests/e2e.web-dashboard.test.ts` | B6 B7 B8 | L0 L1 L2 |
| S3 | Pull requests tab and Overview tile | S1 | `src/renderer/src/components/analytics/PullRequestsTab.tsx` (new), `AnalyticsView.tsx`, `model.ts`, `OverviewTab.tsx`, `src/renderer/src/store/types.ts`, `AnalyticsDashboard.tsx` (refresh-on-open), styles, `tests/analytics-dashboard.test.tsx`, `tests/e2e.usage.test.ts` | B1 B4 B5 (UI) | L0 L1 L2 |

Ready first: S1. Then in parallel: S2, S3.

Compatibility requirement for S2: today's relay rejects a whole manifest with an unknown part id
(`checkPartId` → `invalid`), and develop builds upload to the production relay, which only redeploys
at release. A desktop must keep syncing against a relay that doesn't know PR parts: when an upload
with PR parts is refused as invalid, retry without them and remember that for the session (or an
equivalent mechanism with a regression test). Raise `ANALYTICS_MAX_PARTS` for the new part family.

- [x] S1 PR records, fetch, store, report (PR 799)
- [x] S2 Snapshot, relay and web data path (PR 801)
- [x] S3 Pull requests tab and Overview tile (PR 803)

## Out of scope

- Linking PRs to sessions, harnesses, models or spend.
- PRs in repos that are not Vocs Code projects; PRs authored by others.
- "Shipped" as reaching a release branch or tag.
- Per-commit CI history (first-run pass rate).

## Open

- None.
