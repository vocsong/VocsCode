---
name: vmerge
description: Vocs Code merge step. Use when a verified, reviewed change is ready to ship. Opens the PR with verdict and evidence, applies the repo's merge policy (bundled default is hold for a human), reads the PR back after merge, ticks the spec, and cleans up branches and worktrees safely.
---

# vmerge — land it

Read the **Shared vocabulary** section of `../vcore/SKILL.md` before starting.

## 1. Preconditions

- A verdict file for this branch says VERIFIED, and its patch-id still matches
  (`../vverify/SKILL.md` §5). Otherwise re-verify first.
- Review passed with no surviving blocker/major findings.
- The branch is rebased on the current base; a rebase that changed the patch-id needs re-verify.

## 2. Policy

Read the overlay's `merge.md`: base branch, branch naming, commit/PR title conventions, PR body
format, merge method, and the paths or conditions that always **hold for a human**.

**No `merge.md` → hold**: open the PR and stop; never merge on bundled defaults.

## 3. Open the PR

Commit with the repo's conventions and the user's own git identity (never add co-author or
"generated with" trailers unless the repo asks for them). Push the branch, open the PR into the
base. The body carries:
- what changed and why (outcome terms),
- the verdict line: `Verdict: VERIFIED · patch-id <id> · layers L0 L1 L2 · verifier <family>`,
- the evidence (commands and results; screenshots for UI),
- gate-integrity flags and the blast-radius rung, if any,
- what was not verified and why.

## 4. Merge or hold

- Policy says merge and nothing hits a hold condition → wait for required CI to pass, merge with
  the repo's method.
- Otherwise → leave the PR open, say why in the report.

## 5. Read back

A merge command can report success when it only queued the PR. Fetch the PR state
(`gh pr view <n> --json state,mergedAt,mergeCommit`) and confirm it is merged. If not, report the
real state.

## 6. After merge

- Tick the slice in the spec checklist (this PR or the next).
- Clean up safely: remove the worktree only after unlinking any junction or symlinked folder
  inside it (some removal tools follow links and delete the target); before deleting a branch,
  check no open PR targets it (`gh pr list --base <branch>`); never delete branches you didn't
  create.
- Write the run record (`../vcore/SKILL.md`).
