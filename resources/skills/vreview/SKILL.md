---
name: vreview
description: Vocs Code review. Use after verification, or when asked to review a diff, branch or PR. Runs two separate fresh reviewers on a different model family, Standards (repo rules) and Spec (does exactly what was asked), accepts only evidence-backed findings, flags weakened tests by name, and adds a blast-radius pass for risky diffs.
---

# vreview — judge the diff

Read the **Shared vocabulary** section of `../vcore/SKILL.md` before starting.

Verification proved it works; review judges whether it should land as written.

## Reviewers

Two reviewers, each with a fresh context, on a **different model family** from the builder (see
`../vverify/independent.md`; read-only mode). Never merge or re-rank their findings against each
other — report them under separate headings.

**Standards** — against the repo's rules: the files the overlay's `standards.md` lists (or
AGENTS.md / CLAUDE.md / CONTRIBUTING / conventions docs if there is no overlay). Correctness bugs
belong here too.

**Spec** — against what was asked: the spec section or the plan for this slice. Missing
behaviour, extra behaviour (scope creep), wrong behaviour.

## Brief (both)

```
Review only; do not edit files. Worktree: <path>. Diff: git diff <base>...HEAD.
<Standards: rules files to read> | <Spec: spec path and slice id, or the plan text>.
Read the glossary in this checkout if present: <glossary path>. Newly settled terms: <terms>.
Flag terminology drift that changes the outcome or missing glossary updates for settled terms.
Leave glossary edits to the task owner.
Report findings as: severity (blocker/major/minor) · file:line · what is wrong · evidence.
Evidence is required: a command you ran that fails, or a quoted rule/spec line it breaks.
A finding without evidence is dropped. Style preferences with no rule behind them are dropped.
```

## Gate integrity — always checked

Scan the diff yourself for anything that weakens a gate: a test deleted, skipped or loosened, an
assertion removed, a timeout raised, a lint/type check suppressed, a retry added around a flaky
check, a coverage rule bypassed. List each one **by name to the user** in the report, even if a
reviewer accepted it.

## Blast radius — risky diffs

For diffs touching shared contracts, persistence, permissions, concurrency or anything the
feature map marks high-risk: name the one fact the change's safety rests on ("no caller relies on
X being sync", "old records still parse"), and prove it on this ladder, as high as you can:
1. someone said so → 2. you read the code → 3. you searched every caller → 4. a test shows it →
5. reproduced in the running app. Report the rung reached.

## Outcome

- No surviving blocker/major findings → pass to `../vmerge/SKILL.md`.
- Otherwise → the builder fixes; re-verify (the patch changed); re-review only the axis that
  flagged it. **After 3 rounds on the same slice, stop and escalate** to the user with the
  findings and the attempts.
