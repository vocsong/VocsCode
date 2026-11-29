# Vocs playbooks

Status: draft for sign-off · 2026-11-29

A bundled set of task-type playbooks and shared skills that make agent work in any repo systematic: the same steps, the same proof standard and the same finish line on every harness. Ideas adapted (MIT) from Matt Pocock's `skills`, Lauren Tan's `pstack` (cursor/plugins) and Garry Tan's `gstack`; credits ship with the skills.

## Settled decisions

1. Playbooks per task type, not fixed phases. Each playbook is a fixed step list that draws on shared skills.
2. v1 playbooks: Feature, Bug fix, UI redesign, Refactor.
3. A Retrospective skill reviews how v1 is used and proposes new or changed playbooks and skills.
4. Playbooks start from a direct command or auto-trigger from a normal message. When one auto-triggers, its first line names the playbook so the user can redirect.
5. Global across harnesses: generic defaults, plus repo-specific add-ons and overrides.
6. Bundled with Vocs Code as generic defaults for every user, plus an onboarding grill that builds a repo's own overlay.
7. Hybrid delivery, kept in sync: Vocs Code is the source of truth and syncs the skills into the Claude, Codex and Pi skill folders. Cursor, ACP and native sessions get a short playbook index in the app instructions that points at the skill files.
8. Sync never clobbers edits. Untouched copies update automatically; a copy edited outside the app is flagged "modified locally" with a diff and three choices: keep mine, reset to default, save mine as a personal override.
9. Slots plus replace. Overlays layer bundled → personal → repo, each adding to the one before (later wins on conflict). The slots are the overlay files (`feature-map.md`, `standards.md`, `merge.md`, `formal/`) plus `notes/<skill>.md`, extra rules applied on top of one skill; `overrides/<skill>.md` replaces a whole skill as the escape hatch. (Pack v2: whole-file precedence replaced by layering, and `notes/` added.)
10. Human gates: decisions (grill and spec sign-off, visual go/no-go) and anything irreversible or outward-facing. Everything else runs to done.
11. Feature is size-gated. The agent states its call: small gets a short plan (assumptions, seams), large gets grill → spec → slices. The user can force either path.
12. Specs are Markdown in the repo, one file per feature (`docs/specs/<date>-<slug>.md`): settled decisions, behaviour, test seams, out of scope, slice checklist.
13. Large features build in parallel worktrees. Slicing near the end of the grill/spec breaks the work into independent slices with a dependency graph, designed so parallel builders don't collide.
14. One PR per slice, landed in dependency order once verified and reviewed. The lead session orchestrates and ticks the spec checklist.
15. Verify is an independent re-run: the builder proves the change, then a fresh verifier re-runs the proof without trusting the self-report. Unverified items are named. (Pack v2: the one exception is a layer the verifier's environment can't run, such as a sandbox that can't launch the app; the builder's logged run then counts as `builder-only` and the verdict line says so. The light path for `trivial` changes — no behaviour change at all — is the other exception: the builder's own L0 run and self-review, recorded as `"path":"light"`.)
16. Verification ladder, layers chosen by the repo's feature map (see below). The agent may add layers, never skip mapped ones.
17. L3 formal verification is opt-in per area, built on demand when the onboarding grill or a retrospective flags an area; required for that area afterwards.
18. L3 tooling per property: model-based property tests in the repo's language by default (fast-check for TypeScript); TLA+ only for protocols across processes or machines.
19. L1 test-first where meaningful: seams named up front, red first, mocks only at system boundaries, no tests that restate the code. Bug fixes and behaviour changes always get a failing-first regression test. (Pack v2: if one truly can't be written, L1 is INCONCLUSIVE and the PR is held — never skipped.)
20. L2 runtime proof is scripted first, evidence in the PR. A new user-visible flow gets a new suite. Manual driving (CDP, Cua, browser tools) counts only when a suite isn't sensible, labelled manual.
21. Verdicts (VERIFIED / NOT VERIFIED / INCONCLUSIVE) are keyed to `git patch-id`. A clean rebase keeps the verdict; any change to the slice's code voids it. Only VERIFIED lands. The base branch's CI still runs after each landing.
22. Review has two axes, evidence-gated: Standards (repo rules) and Spec (does exactly what the spec or plan says), each a fresh reviewer. A finding needs a failing run or a cited rule or spec line. Weakened tests, raised timeouts and suppressed checks are flagged to the user by name. Risky diffs get a blast-radius pass.
23. Reviewers and the verifier run on a different model family from the builder (a Vocs Code session or an installed CLI); otherwise a fresh same-harness agent, stated in the report.
24. The builder fixes findings: fix → re-verify → re-review the flagging axis. After 3 failed rounds on one slice, escalate to the user.
25. Bundled merge default: hold for a human. The onboarding grill sets each repo's policy (Vocs Code: auto-merge per AGENTS.md).
26. A bug that won't reproduce escalates with evidence (attempts, ranked hypotheses, what would unblock); a diagnostics-only PR may be proposed for approval. No fix ships for a bug nobody has seen fail.
27. UI redesign shows 2–3 directions as real-app screenshots beside the current "before"; the user picks or mixes.
28. A refactor merges only when the pins stay green and the improvement stated up front shows in the diff; otherwise revert.
29. The retrospective runs on demand, nudged by Vocs Code after a batch of runs. Proposals follow the order structure → check → test → docs/skill text, each a diff for approval.
30. Run records live per repo in `.vocs-code/playbooks/runs.jsonl` (already excluded from git).
31. Repo overlays are committed in one harness-neutral folder; the playbooks read it directly, so nothing is synced into a repo's own harness folders.
32. Bundled skills use the `v` prefix, no hyphen, on the command and the folder: `vfeature`, `vbugfix`, `vredesign`, `vrefactor`, `vretro`, `vsetup`.
33. The repo overlay folder is `.vocs/playbooks/`.
34. Sync is on by default and announced: a one-time notice says what was added where, and a per-harness switch on the Skills page turns it off (removing untouched copies).
35. Build order: content first and dogfood it on Vocs Code, then the app machinery.

Stated defaults (changeable without a new decision): the grill asks one question at a time, each with a recommendation, using the native question picker when the harness has one; at most 3 parallel builders; builders run on the lead's harness; after merge the agent reads the PR back to confirm it merged, ticks the spec and cleans up the worktree and branch safely (unlink junctions first, never delete a branch with stacked PRs); a guard counts as a bug fix only when the state it handles is legitimate; perf claims pass the benchmark checklist.

## Skills (v1)

Playbooks (command and auto-trigger):

| Skill | Steps |
| --- | --- |
| `vfeature` | Size call. **Small:** plan with assumptions and seams → build → `vverify` → `vreview` → `vmerge`. **Large:** `vgrill` → `vspec` (with `vslice`) → **sign-off gate** → parallel builders in worktrees, one per ready slice → per slice `vverify` → `vreview` → fix loop → `vmerge` in dependency order → tick the spec. |
| `vbugfix` | Reproduce: one command shown failing on this symptom before any hypothesis → minimise → 3–5 falsifiable hypotheses → tagged debug logs (`[DEBUG-xxxx]`) → root cause (re-examine the shared premise after 2 failed fixes) → failing regression test → fix → remove debug logs → `vverify` → `vreview` → `vmerge`. No repro → escalate. |
| `vredesign` | Capture "before" → 2–3 directions on a prototype branch → screenshots → **pick gate** → build properly with e2e upkeep → `vverify` (screenshots as L2 evidence) → `vreview` → `vmerge`. |
| `vrefactor` | State the intended gain → characterization pins → wide changes as expand → migrate → contract slices → change → pins green and gain shown, else revert → `vverify` → `vreview` → `vmerge`. |

Building blocks (called by the playbooks by relative path, `../<name>/SKILL.md`, so they work on every harness that has the synced folder):

| Skill | Purpose |
| --- | --- |
| `vgrill` | Interview: facts are the agent's to look up, decisions are the user's. One question at a time with a recommendation, stakes and reversibility. Ends with numbered settled decisions. |
| `vspec` | Writes the settled decisions up without new questions: behaviour, seams, out of scope, slice checklist. |
| `vslice` | Breaks a spec into independent vertical slices with a dependency graph, sized for one builder in one worktree. |
| `vverify` | Looks up the diff's areas in the feature map, clears every required layer, then has an independent verifier on another model family re-run the proof. Records the verdict with the patch-id. |
| `vreview` | Standards and Spec reviewers, evidence-gated; gate-integrity flags; blast-radius for risky diffs. |
| `vmerge` | Opens the PR with verdict and evidence; applies the repo's merge policy; reads back after merge; ticks the spec; safe cleanup. |
| `vformal` | Builds an L3 check for one area: picks the property and tool, shows the check catches a broken variant, adds it to the feature map. |
| `vsetup` | Onboarding grill for a repo: writes `.vocs/playbooks/` (feature map, merge policy, standards source, base branch, commands, L3 candidates). |
| `vretro` | Reads run records and session history; proposes playbook and skill changes in the order structure → check → test → docs. |

## Verification ladder

| Layer | What | Notes |
| --- | --- | --- |
| L0 static | Typecheck, lint, build | Never the only proof of behaviour. |
| L1 tests | Tests at named seams, red first | Decision 19. |
| L2 runtime | The real app, CLI or API on the touched surface | Scripted first; evidence in the PR (decision 20). |
| L3 formal | Model-based property tests or TLA+ for a stateful protocol | Opt-in per area (decisions 17–18). |
| Measurement | Benchmark checklist for any perf number | Why not double; tuned; physical limits; errors; reproduces (alternating A/B, 5+ runs); matters end to end; work actually happened. |

## Repo overlay: `.vocs/playbooks/`

| File | Fills |
| --- | --- |
| `feature-map.md` | Area → paths → required layers → the exact commands or suites that clear each layer. |
| `standards.md` | Where the Standards reviewer reads repo rules (e.g. AGENTS.md, docs/CONVENTIONS.md, docs/TESTING.md coverage rules). |
| `merge.md` | Base branch, PR conventions, merge policy and the paths that always hold for a human. |
| `formal/` | One file per L3 area: property, tool, recheck command. |
| `notes/<skill>.md` | Extra rules or steps applied on top of one bundled skill (pack v2). |
| `overrides/<skill>.md` | Full replacement for one bundled skill (escape hatch). |

A personal overlay uses the same layout in `~/.vocs/playbooks/`, a fixed path that also works when the harness CLIs run outside Vocs Code.

## Run record

Two JSON lines per run — a start line and an end line sharing a `run` id — in `<main checkout>/.vocs-code/playbooks/runs.jsonl` (pack v2; readers pair them, and a start with no end is an abandoned run): `ts`, `playbook`, `trigger` (command/auto), `size` (trivial/small/large), `harness`, `gates` (asked, answered), `slices`, `reviewRounds`, `verdicts`, `escalations`, `overridesUsed`, `outcome` (started / merged / held / escalated / abandoned), `pr`.

## PR plan

1. **Content.** The `v*` skills as bundled resources in `resources/skills/`, credits, and the Vocs Code repo's own `.vocs/playbooks/` overlay (feature map seeded from docs/TESTING.md, merge policy from AGENTS.md). Installed into the user's harness folders by hand for dogfooding.
2. **Sync.** Bundled → Claude, Codex and Pi skill folders with a hash manifest (never clobber), the first-run notice, and per-harness switches.
3. **Skills page and index.** "Modified locally" status with diff and keep/reset/save-as-override; the playbook index for Cursor, ACP and native sessions.
4. **Retro nudge.** Read run records; nudge after a batch of runs.
5. **Pack v2** (from dogfooding PR 2 and a review against Pocock and pstack): `varchitect`; a light path for trivial changes; review convergence (round 2+ blocks only on evidenced blockers/majors: a reproduction, a precise failing path, or a quoted rule or spec line); INCONCLUSIVE opens a held PR instead of looping; state files in the main checkout keyed by a slash-safe branch key; layered overlays and `notes/`; working verifier invocations and sandbox limits; deeper bugfix, refactor, review, merge, redesign and formal-check rules; building blocks user-invoked on Claude, Pi and Codex.

## Out of scope (v1)

Playbooks beyond the four (investigation, perf, release, docs) until a retrospective asks for them; personas; telemetry; deploy and canary steps; a bundled browser daemon (Cua already covers browser driving); GitHub-issue-based specs.
