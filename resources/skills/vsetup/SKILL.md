---
name: vsetup
description: Vocs Code repo onboarding for the v* playbooks. Use when a repo has no .vocs/playbooks/ overlay, or the user wants to set up or update it. Reads the repo, grills the user only on real decisions, and writes the committed overlay - feature map, standards, merge policy and formal-check candidates.
---

# vsetup — build a repo's overlay

Read the **Shared vocabulary** section of `../vcore/SKILL.md` before starting. Read the same file
for the overlay layout, and `../vgrill/SKILL.md` for how to ask.

## 1. Learn the repo (facts — don't ask)

Read: AGENTS.md / CLAUDE.md / CONTRIBUTING, testing and release docs, package scripts or
Makefile, CI workflows, the test folder layout, branch protection (`gh api` if available), recent
PR titles and merge methods (`gh pr list --state merged --limit 20`).

Draft every file below from what you found. Prefer **pointing at** an existing doc over copying
it: a copy goes stale; a pointer stays true.

## 2. Grill the gaps (decisions — ask)

Only what the repo can't tell you, one question at a time, with your recommendation. Typical:
- Auto-merge, or hold for a human? Under which conditions always hold?
- Which areas are high-risk (need blast radius) and which are candidates for L3 formal checks?
- Where do specs live, if not `docs/specs/`?
- Anything the playbooks must never do in this repo?

## 3. Write `.vocs/playbooks/`

**`feature-map.md`** — areas → paths → required layers → exact commands:

```markdown
| Area | Paths | Layers | Commands |
| --- | --- | --- | --- |
| Any code | src/**, scripts/** | L0 | npm run typecheck; npm run build |
| Billing | src/billing/** | L0 L1 L2 | npx vitest run tests/billing*.test.ts; <e2e command> |
```
plus: how to run L2 (E2E command, app launch recipe, screenshot location), live/opt-in checks
and when they apply, and **L3 candidates** (areas only; `../vformal/SKILL.md` builds them later).

**`standards.md`** — the rules files the Standards reviewer reads, high-risk paths and their
required test shapes, and the spec location if not the default. Link `docs/GLOSSARY.md` when it
exists, or seed it with a few agreed terms if the repo wants one. Don't duplicate definitions in
the overlay.

**`merge.md`** — base branch, branch naming, commit/PR title rules, PR body format, merge method,
merge policy (`auto` or `hold`), the always-hold conditions, and post-merge cleanup quirks.

Leave `formal/` and `overrides/` empty unless the user asked for them.

## 4. Prove the map

Pick one area and run its commands end to end once. A map that has never been run is a guess.
Fix what fails, then open the overlay as a PR through `../vmerge/SKILL.md`.
