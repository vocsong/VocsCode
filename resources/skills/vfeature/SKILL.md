---
name: vfeature
description: Use when a codebase should gain new behaviour - a feature, capability, command, setting, flow or integration. Sizes the work, then a short plan or grill, spec and parallel slices, builds test-first, independently verifies, reviews on two axes and merges.
---

# vfeature — build a feature

Read `../vcore/SKILL.md` first and follow it (announce, size, overlay, gates, run record, report).

## 1. Size call

State `trivial`, `small` or `large` (see vcore) in the announce line. The user can force any size.
One slice of an already signed-off spec is `small`.

## 2. Small path

1. Write a short plan in the chat: what changes, the data shape or state model first (types,
   states, transitions) when there is one, the assumptions you are making, and the test seams. No
   gate unless an assumption is a real user decision.
2. Build it on a branch, test-first where a meaningful seam exists.
3. `../vverify/SKILL.md` → `../vreview/SKILL.md` → `../vmerge/SKILL.md`.

## 3. Large path

1. **Grill** — `../vgrill/SKILL.md` until no open decisions remain. A fork a quick prototype can
   settle gets a prototype, not a question.
2. **Spec** — `../vspec/SKILL.md` writes `docs/specs/<YYYY-MM-DD>-<slug>.md` (or the location
   `standards.md` names), with slices from `../vslice/SKILL.md`.
3. **Gate: spec sign-off.** Show the settled decisions, the test seams and the slice graph; wait for
   a yes. A contested design (two credible shapes) gets `../varchitect/DESIGN-IT-TWICE.md` first.
4. **Build in parallel.** For every slice whose dependencies have landed, start one builder in its
   own worktree (at most 3 at once unless the overlay says otherwise):
   - Use the harness's subagent tool with worktree isolation when it has one. Otherwise
     `git worktree add <path> -b <branch> <base>` and start a builder there with a CLI (see
     `../vverify/independent.md` for invocations — builders get write access, not read-only).
   - Brief each builder with: the spec path, its slice section, the seams, the files it owns and
     must not touch, a shared notes file for exploration findings (so builders don't each
     re-explore), absolute paths, and "follow vverify §1–3 before reporting done" (the lead runs the
     independent re-run and the verdict). Include the glossary path in the builder's checkout if
     present and any newly settled terms before building.
   - You are the lead: you own the design and the verdicts; builders write the code.
5. **Per slice**, when a builder reports done: `../vverify/SKILL.md` (independent re-run) →
   `../vreview/SKILL.md` (fix loop and convergence rules there) → `../vmerge/SKILL.md`. Land in
   dependency order; rebase the next ready slices on the new base.
6. Tick each slice in the spec's checklist as it lands; the last slice's tick gets its own small
   follow-up if needed.
7. When all slices are in, run the spec's end-to-end acceptance check once on the base branch and
   report.

## Done means

- Every slice merged (or held per `merge.md`) with a verdict and a clean review.
- The spec checklist matches reality.
- The run record is written.
