---
name: vfeature
description: Vocs Code feature playbook. Use when the user asks to add new behaviour, a capability, a command, a setting or a flow to a codebase. Sizes the work, then runs plan or grill-spec-slices, build, independent verify, two-axis review and merge.
---

# vfeature — build a feature

Read `../vcore/SKILL.md` first and follow it (announce, overlay, gates, run record, report).

## 1. Size call

Look at the request and the code it touches, then state your call in one line:
- **Small** — fits one PR, few open decisions. → step 2.
- **Large** — several PRs, or decisions only the user can make. → step 3.

The user can force either path with one word ("small", "full"). When unsure, say why and pick
large.

## 2. Small path

1. Write a short plan in the chat: what changes, the assumptions you are making, and the test
   seams (where a test will catch this; see `../vverify/SKILL.md` on L1). No gate unless an
   assumption is a real user decision.
2. Build it on a branch, test-first where a meaningful seam exists.
3. `../vverify/SKILL.md` → `../vreview/SKILL.md` → `../vmerge/SKILL.md`.

## 3. Large path

1. **Grill** — `../vgrill/SKILL.md` until no open decisions remain.
2. **Spec** — `../vspec/SKILL.md` writes `docs/specs/<YYYY-MM-DD>-<slug>.md` (or the location
   `standards.md` names), including slices from `../vslice/SKILL.md`.
3. **Gate: spec sign-off.** Show the settled decisions and the slice graph; wait for a yes.
4. **Build in parallel.** For every slice whose dependencies have landed, start one builder in
   its own worktree (at most 3 at once unless the overlay says otherwise):
   - Use the harness's subagent tool with worktree isolation when it has one; otherwise
     `git worktree add <path> -b <branch> <base>` and start the builder there.
   - Brief each builder with: the spec path, its slice section, the seams, the files it owns and
     must not touch, and "follow `../vverify/SKILL.md` before reporting done". Include the
     glossary path in the builder's checkout and any newly settled terms before building.
   - You are the lead: you own the design and the verdicts; builders write the code.
5. **Per slice**, when a builder reports done: `../vverify/SKILL.md` (independent re-run) →
   `../vreview/SKILL.md` → fix loop (builder fixes; max 3 rounds, then escalate) →
   `../vmerge/SKILL.md`. Land in dependency order; rebase the next ready slices on the new base.
6. Tick the slice in the spec's checklist as it lands (in the same PR or the next one).
7. When all slices are in, run the spec's end-to-end acceptance check once on the base branch
   and report.

## Done means

- Every slice merged (or held per `merge.md`) with a VERIFIED verdict and a clean review.
- The spec checklist matches reality.
- The run record is written.
