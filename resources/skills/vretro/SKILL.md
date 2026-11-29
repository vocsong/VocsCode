---
name: vretro
description: Vocs Code retrospective for the v* playbooks. Use when the user asks for a retro, or after a batch of playbook runs, to learn from run records and session history and propose concrete changes - structure first, then checks, tests, and docs or skill text last - each as a diff for approval.
---

# vretro — improve the playbooks from real use

Read the **Shared vocabulary** section of `../vcore/SKILL.md` before starting.

## 1. Gather

- Run records: `<repo>/.vocs-code/playbooks/runs.jsonl` (all repos the user names).
- Session history for those runs (the harness's history or memory tools, if available).
- The PRs they produced (`gh pr view`), especially review rounds, escalations and holds.

## 2. Find patterns, not anecdotes

Look for repeats across runs:
- gates that were asked and always answered the same way (should be a default),
- escalations and 3-round review loops (what kept failing?),
- verify layers that were often INCONCLUSIVE (missing tooling? wrong map?),
- size calls the user overrode,
- tasks where no playbook fit (`note` field) — candidates for a new playbook,
- the same mistake corrected by the user in different sessions,
- recurring ambiguity about the same term that caused different outcomes or rework.

A finding must still be true in six months; skip one-off noise.

## 3. Propose fixes in this order

For each pattern, choose the **highest** fix that works:
1. **Structure** — change the code or architecture so the mistake can't happen.
2. **A check** — a type, lint rule or script that catches it automatically. Show the check fails
   on a real past mistake before proposing it.
3. **A test** — when a check can't express it.
4. **Docs or skill text** — last: an edit to a v* skill, the overlay, AGENTS.md or the project wiki.

Keep a table: rule → what enforces it (structure / check / test / text).

## 4. Hand back

Present the proposals ranked by impact, each with the evidence (run ids, PRs) and the exact diff.
Apply only what the user approves:
- bundled skill changes → as personal or repo overrides (never edit the synced bundled copy),
  plus a note for upstreaming into Vocs Code;
- overlay changes → a PR in the repo;
- new playbook ideas → a short brief for `../vfeature/SKILL.md`.
