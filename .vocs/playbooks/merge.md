# Merge policy — Vocs Code

Authority: [AGENTS.md](../../AGENTS.md) and [docs/RELEASING.md](../../docs/RELEASING.md). This file
summarises them for `vmerge`; if they disagree, they win.

- **Base branch:** `develop`. Never rewrite `develop` or `master` history.
- **Branch:** your own agent branch, `<agent>/<slug>`. Rebase or force-push only branches you created.
- **Title:** Conventional Commits (`feat:`, `fix:`, `perf:`, `docs:`, `test:`, `refactor:`,
  `chore:`, `ci:`). A one-commit PR carries the title on the commit itself (the squash takes the
  commit subject); a multi-commit PR needs it on the PR title.
- **Identity:** the git identity `git config` resolves. No `Co-Authored-By` or "Generated with"
  trailers; never override author or committer.
- **GitHub text:** no `#<digits>` unless it means that issue or PR; say "review item 3".
- **PR body:** the repo's report shape — Task, Done, Files, Verification, PR, Notes — plus the
  vmerge verdict line and evidence.
- **Method:** `gh pr merge <n> --squash` (add `--subject "<conventional title>"` if the head commit
  subject isn't conventional). From a worktree, delete the remote branch separately after the
  merge is confirmed rather than relying on `--delete-branch`.

## Policy: auto

Merge once VERIFIED, review is clean and required CI is green.

## Always hold for the user

- touching permission gating or secrets handling;
- a required verification layer was skipped or INCONCLUSIVE;
- an ambiguous requirement the user hasn't confirmed;
- a destructive action;
- the user said to hold the PR for review;
- UI redesigns until the user has approved the visuals.

Ship PRs (`develop` → `master`) and release PRs are out of scope for the playbooks: follow
RELEASING.md by hand.
