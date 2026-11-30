# Deterministic playbook verification

Status: done · 2026-11-30 · tracks issue 781

A Lead, Builder, verifier, reviewer or resumed session can't currently answer three questions
mechanically: what must run, what actually ran, and does that proof still apply to the head we're
about to ship. The playbooks say what to do; nothing checks the handoffs. This spec adds small
executable checks at those handoffs, reusing the existing changed-test plan, portable verification
records and the develop PR gate, without adding a second verification system or changing the
release tiers.

## Settled decisions

1. All five workstreams of issue 781 ship in this run, plus a fix for the Windows Builder cleanup
   failures that keep `develop` CI red.
2. This run takes over draft PR 776 (deterministic changed-test plan). It merges `develop` into that
   branch (no history rewrite), finishes it and merges it as the base for check planning. Its
   other worktree is left alone.
3. Readiness is **report-only** in this run. No branch-protection change; nothing new blocks a merge
   except the existing head-matched squash (`--match-head-commit`), which the merge helper uses.
4. Requirements come from a **trusted policy read from the base commit**, never from the
   candidate's copy. A candidate can add checks, but it can't remove or waive a required one.
5. An empty selection, a plan, a skip, an uncollected test, or a setup/collection/import failure is
   never behavioral proof, and never counts as red for a regression either.
6. The skill-pack delivery check compares the candidate with the **merge base**: a changed pack
   hash without a version bump fails, a correct bump passes, and an unrelated edit needs no bump.
   The existing assertion that the configured hash matches the actual bundle stays.
7. The focused Windows PR job runs only when a develop PR touches Builder lifecycle paths. The full
   Windows and Electron suites stay in their existing tier.
8. The packaged install, upgrade and discovery smoke covers one representative harness (Claude),
   offline, in an isolated harness home. It doesn't certify every harness.
9. The integrated acceptance scenario is offline: a scripted Builder, a throwaway Git repo, a bare
   remote and a fake `gh`. It uses no provider credentials and publishes nothing. Live acceptance
   with a real harness stays a separate opt-in gate.
10. Run records keep **slice merge state** separate from **feature acceptance**.
11. Old run records and verification records aren't migrated; only new ones are validated.

Defaults: new scripts are dependency-free Node ESM under `scripts/` with a `.d.mts` where callers
import them, the same as the existing scripts. They emit JSON on stdout and diagnostics on stderr,
with exit `0` for ready/pass, `1` for not ready/fail and `2` for usage or input errors, matching
`verify-evidence.mjs`.

## Behaviour

**B0 — Windows Builder cleanup.** `builders.mjs cleanup` recognizes its own worktrees when the
recorded or discovered path uses a different spelling of the same directory, such as an 8.3 short
name (`RUNNER~1`), a different drive-letter case or different separators. It still refuses
unrelated paths, dirty worktrees, nested repositories and processes that only mention the path.

**B1 — Pack version check.** On a develop PR, the gate fails with a message naming the old and new
hashes when the bundled pack's hash changed but `SKILL_PACK_VERSION` didn't go up from the merge
base. It rejects any version decrease, even with an unchanged pack hash. It passes on a correct
bump or an unchanged pack with no version decrease.

**B2 — Focused Windows PR job.** A develop PR that changes Builder lifecycle code
(`resources/skills/vcore/scripts/**`, the vfeature wake extension, or their tests) runs the
Windows-only Builder tests on `windows-latest` before merge. Other develop PRs don't start the job,
or the job reports that it was skipped as not applicable.

**B3 — Install, upgrade, discover.** Starting from a fresh isolated home, the real bundled pack
installs; then an upgrade from a previous pack version updates an unmodified managed copy, keeps a
user-modified copy, and the updated skill is discoverable with its expected invocation visibility.

**B4 — Check plan.** For a pinned base and candidate SHA, `check-plan` emits a stable, sorted list
of checks. Each has a stable ID, its selection reasons, whether it's required or optional, its kind
(`command`, `suite`, `manual` or `live`) and a maintained command or procedure. Rules come from the
policy file at the base commit. Overlapping rules add up, and paths no rule covers fall back to a
conservative full offline run. Unavailable prerequisites show up as `blocked` before dispatch,
and the offline-suite list comes from the PR 776 plan.

**B5 — Readiness.** `pr-readiness` reports `READY` or `NOT READY` with a precise list of reasons
for a candidate. It checks the observed remote PR head, the review record's head, and every
required check in the trusted plan against a verification record:

- the remote head moved;
- inputs went stale even though the patch ID didn't change;
- the review is stale or missing;
- a required check `FAIL`ed, was `BLOCKED`, was `NOT RUN`/skipped, or was never collected.

It reports exactly which checks can carry forward (their inputs still match) and which must be
rerun, including when resuming from a mix of current, stale and missing results. Its merge helper
refuses to merge when the head changed between the readiness check and the merge.

**B6 — Regression replay.** `regression-replay` takes a named assertion (test file plus test name)
and runs it at pinned baseline and candidate SHAs, with optional explicit neutral fixture
preparation and a stable seed where randomness applies. It reports `CONFIRMED` only when the
assertion itself fails on the baseline for the expected reason and passes on the candidate. A
setup, collection or import failure, a skip, or a result from a different build is `INCONCLUSIVE`.
It writes a verification-record entry that captures the build, environment, seed, replay command
and evidence references, with no private payloads.

**B7 — Integrated acceptance.** An offline scenario exercises the whole chain: dispatch, then
status/wake, the verification and review handoff, readiness, the merge readback, and cleanup. It
covers a successful run, a Builder that reports `done` without valid proof (readiness says not
ready), an interrupted and resumed run, and a cleanup that keeps unrelated and dirty worktrees.
The docs name what the scenario doesn't cover.

**B8 — Playbooks use it.**

- `vfeature`'s "Done means" requires a recorded integrated-acceptance result (or an explicit
  rollout gate), separate from slice merges.
- `vverify` uses the check plan and records results in the portable record format.
- `vmerge` records the report-only readiness result and uses a head-matched squash against the
  verified and reviewed head. The readiness merge helper is optional.
- `vspec` gives each material acceptance criterion an ID, a fixture or starting state, an
  observable expected outcome and an owner.
- `vbugfix` uses the replay script for its regression proof.
- The feature map and TESTING.md point to these tools, and the glossary defines the new terms.

## Test seams

| Behaviour | Seam | Catches | Misses | Layers |
| --- | --- | --- | --- | --- |
| B0 | `tests/playbook-builders-cleanup.test.ts` with a temp dir reached through its 8.3 short name on Windows (a real short path, not a mock) | the CI failure class | non-NTFS volumes without short names | L0 L1 (Windows) |
| B1 | new vitest file running the check against throwaway Git repos with a fake pack | hash-only change, bump, decrease, unrelated edit, missing base | nothing at runtime | L0 L1 |
| B2 | `tests/ci-workflow.test.ts` parses `ci.yml` | job wiring, path filter, tier separation | real runner behavior (seen on the PR's own CI) | L0 L1 |
| B3 | new vitest file using `SkillPackService` plus harness discovery in a temp home | update, preserve and discoverability | other harnesses; the signed installer | L0 L1 |
| B4 | table tests over a throwaway repo with policy at base and candidate | each path class from issue 781, stable ordering, policy tampering, empty selection | indirect effects outside the import graph (hence the fallback) | L0 L1 |
| B5 | table tests with fixture records and a fake `gh` | every NOT READY reason, reuse, resume, a head change before merge | GitHub's real API shape (one recorded fixture) | L0 L1 |
| B6 | tests with a throwaway repo containing a real tiny vitest project | red-for-the-right-reason, setup failure, skip, different build, seed recorded | flaky tests that pass by chance on the baseline | L0 L1 |
| B7 | one scenario test file that drives `builders.mjs`, the readiness and merge helpers, and cleanup against a bare remote | the orchestration contract end to end | model behavior and real harness wake semantics | L0 L1 |
| B8 | `tests/v-playbooks.test.ts` and `tests/skill-pack.test.ts` | the skill text references the tools; pack bumped | whether agents follow the prose | L0 L1 |

## Prior art

- `scripts/verify-evidence.mjs` (`validateEvidence`, snapshot fingerprints) — reuse for B5 and B6;
  don't fork it.
- `scripts/test-changed.mjs --plan` (PR 776) and `scripts/test-changed-scope.mjs` — the B4
  offline-suite source.
- `scripts/test-pr.mjs`, `scripts/test-report-check.mjs` — the "skipped is not passed" check and the
  JSON report parsing to reuse in B5 and B6.
- `scripts/test-platform-gates.mjs`, `scripts/test-windows-offline.mjs` — the Windows file
  selection for B2.
- `tests/playbook-builders-cleanup.test.ts`, `tests/pi-builder-wake.test.ts` — the throwaway-repo
  and fake-`gh` patterns for B0 and B7.
- `src/main/skill-pack.ts`, `src/main/skill-pack-bundle.ts`, `tests/skill-pack.test.ts` — B1 and B3.
- `docs/RELEASING.md` head-matched squash — the B5 merge helper wraps it.

## Slices

No two slices that can run at the same time edit the same file. Shared docs (`docs/TESTING.md`,
the feature map, the glossary, `scripts/pr-test-files.json`) and every `resources/skills/**`
prose edit belong to S8 only. Until then, each script documents its own usage in a header comment,
and its new test reaches the PR gate through the import graph. Any slice that edits
`resources/skills/**` bumps the pack version, so S0 and S8 are serialized.

| id | slice | depends on | owns | acceptance | layers |
| --- | --- | --- | --- | --- | --- |
| P0 | Finish PR 776 | — | `scripts/test-changed.mjs`, `tests/test-changed.test.ts`, its doc hunks | PR 776 CI green, then merged | L0 L1 |
| S0 | Windows cleanup path identity | — | `resources/skills/vcore/scripts/builders.mjs`, `tests/playbook-builders-cleanup.test.ts`, pack version/hash | the failing Windows cases pass locally on Windows through a short path, and on the PR | L0 L1 |
| S1 | Base-aware pack version check | — | `scripts/skill-pack-version.mjs`(+`.d.mts`), `tests/skill-pack-version.test.ts`, the tautological assertion in `tests/skill-pack.test.ts`, its allowlist line in `scripts/pr-test-files.json` | B1 table | L0 L1 |
| S3 | Install, upgrade, discover smoke | — | `tests/skill-pack-upgrade.test.ts` | B3 cases | L0 L1 |
| S2 | Focused Windows PR job | S0 | `.github/workflows/ci.yml`, `tests/ci-workflow.test.ts`, `docs/RELEASING.md` Windows Builder rules | B2; the job is green on its own PR | L0 L1 |
| S4 | Check plan | P0 | `scripts/check-plan.mjs`(+`.d.mts`), `scripts/check-policy.json`, `tests/check-plan.test.ts` | B4 table | L0 L1 |
| S6 | Regression replay | — | `scripts/regression-replay.mjs`(+`.d.mts`), `tests/regression-replay.test.ts` | B6 cases | L0 L1 |
| S5 | Readiness report and merge helper | S4 | `scripts/pr-readiness.mjs`(+`.d.mts`), `tests/pr-readiness.test.ts` | B5 table | L0 L1 |
| S7 | Integrated acceptance scenario | S0, S5 | `tests/playbook-acceptance.test.ts` and its fixtures | B7 cases | L0 L1 |
| S8 | Playbooks, docs and glossary adopt it | S1–S7 | `resources/skills/**`, pack version/hash, `docs/TESTING.md`, `docs/VERIFICATION-RECORDS.md`, `docs/GLOSSARY.md`, `.vocs/playbooks/feature-map.md`, `scripts/pr-test-files.json` | B8; `v-playbooks` + `skill-pack` tests | L0 L1 |

Ready first: P0, S0, S1, S3, S6 (at most three Builders at once). Then S2 after S0, S4 after P0,
S5 after S4, S7 after S0 and S5, and S8 last. The integrated scenario (S7) is the spec-wide
acceptance check and runs once more on `develop` after S8 lands.

- [x] P0 Finish and merge PR 776
- [x] S0 Windows Builder cleanup recognizes short and differently spelled paths
- [x] S1 Base-aware skill-pack version check
- [x] S3 Packaged install, upgrade and discovery smoke (Claude)
- [x] S2 Focused Windows Builder job on develop PRs
- [x] S4 Check plan from trusted base policy
- [x] S6 Regression replay with pinned SHAs and seeds
- [x] S5 Report-only readiness and head-matched merge helper
- [x] S7 Offline integrated acceptance scenario
- [x] S8 Playbooks, docs and glossary adopt the tools
- [x] Integrated acceptance passes on `develop` (at `e55023e8`: `tests/playbook-acceptance.test.ts` plus the tool suites, 215 tests across 8 files, no skips)

## Out of scope

- Making readiness blocking, or any branch-protection change.
- Moving the full Windows, Electron or packaged release suites onto develop PRs.
- Certifying harnesses other than Claude for install, upgrade and discovery.
- Signing or authenticating verification records; migrating old run or verification records.
- Live, credentialed acceptance with a real harness (stays an opt-in gate).

## Open

- None.
