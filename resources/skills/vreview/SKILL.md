---
name: vreview
description: Use after verification, or when asked to review a diff, branch or PR. Two separate fresh reviewers on another model family - Standards (repo rules, correctness) and Spec (exactly what was asked) - keep only evidence-backed findings, flag weakened tests by name, add a blast-radius pass for risky diffs, and converge within three rounds.
---

# vreview — judge the diff

Read the **Shared vocabulary** section of `../vcore/SKILL.md` before starting.

Apply the overlay rules in `../vcore/SKILL.md` (including `notes/vreview.md`). Verification proved
it works; review judges whether it should land as written.

## 0. Precheck

The diff against the base is non-empty and the tree is clean. Skip anything tooling already
enforces (formatting, lint rules, type errors) — that's not a reviewer's job.

## Reviewers

Two reviewers, each with a fresh context, on a **different model family** from the builder (see
`../vverify/independent.md`; read-only mode). Report their findings under separate headings; never
merge or re-rank them against each other.

**Standards** — the rules files the overlay's `standards.md` lists (or AGENTS.md, CLAUDE.md,
CONTRIBUTING and conventions docs without an overlay), plus correctness bugs.

**Spec** — against what this playbook was asked to deliver:

| Playbook | The spec is |
| --- | --- |
| `vfeature` | the spec section or the plan for this slice |
| `vbugfix` | the symptom and the stated root cause; nothing else changed |
| `vrefactor` | the stated gain, and no behaviour change |
| `vredesign` | the direction the user picked |

No spec available → skip that axis and say so.

## Brief (both, ~400 words max)

```
Review only; do not edit files. Worktree: <path>. Diff: git diff <base>...HEAD.
<Standards: rules files to read> | <Spec: the spec text or path>.
Read the glossary in this checkout if present: <glossary path>. Newly settled terms: <terms>.
Flag terminology drift that changes the outcome or missing glossary updates for settled terms.
Leave glossary edits to the task owner.
Report findings as: severity (blocker/major/minor) · file:line · what is wrong · evidence.
Evidence is required: a command you ran that fails, a quoted rule or spec line it breaks, or a
precise step-by-step code path showing the failure. If you can't run a repro in read-only mode,
give the exact repro steps.
A problem the base branch already has doesn't count unless this diff copies it or newly reaches it.
Findings without evidence, and style preferences with no rule behind them, are dropped.
```

## Gate integrity — always checked

Scan the diff yourself for anything that weakens a gate: a test deleted, skipped or loosened, an
assertion removed, a timeout raised, a lint or type check suppressed, a retry added around a flaky
check, a coverage rule bypassed, a refactor's characterization pins edited. List each one **by name
to the user** in the report, even if a reviewer accepted it.

## Blast radius — risky diffs

For diffs touching shared contracts, persistence, permissions, concurrency, IPC or anything the
overlay marks high-risk: name the one fact the change's safety rests on ("no caller relies on X
being sync", "old records still parse") and prove it as high as you can:

1. someone said so
2. you read the code
3. you walked the failure step by step and showed it can't reach (listing callers is not this)
4. a test shows it
5. reproduced in the running app

Look where grep stops: library source at the pinned version, timing (microtasks, teardown order),
wire formats and stored data, feature flags, other processes reading the same files. A code graph's
impact analysis helps here when the repo has one. Report the rung reached.

## Rounds and convergence

- Pass when no blocker or major finding survives → `../vmerge/SKILL.md`.
- Otherwise the builder fixes; re-verify (the patch changed); re-review only the axis that flagged.
- Repro steps a reviewer couldn't run: the lead runs them before accepting the finding; a repro
  that doesn't reproduce drops the finding.
- **From round 2 on, only evidenced blockers and majors block** — a reproduction, a precise failing
  code path, or a quoted rule or spec line the diff breaks. Minors and speculative edge cases go into
  the PR's Notes for later.
- **After 3 rounds on the same slice, stop and escalate** to the user: the remaining findings, the
  fixes made so far, and your recommendation (merge with notes, or another round).
