---
name: vcore
description: Shared rules and index for the Vocs Code v* playbooks (vfeature, vbugfix, vredesign, vrefactor). Every v* playbook reads this first. Use it directly when asked which playbook fits a task or how the v* playbooks work.
---

# vcore — shared rules for v* playbooks

Every v* playbook follows these rules. Skills sit side by side, so `../<name>/SKILL.md` from this
file reaches any other v* skill. Read a building block in full when a step names it; do not work
from memory of it.

## Playbooks

| Task | Playbook |
| --- | --- |
| New behaviour or capability | `vfeature` |
| Something broken, wrong or flaky | `vbugfix` |
| Visual or interaction redesign of existing UI | `vredesign` |
| Structure change with no user-visible behaviour change | `vrefactor` |
| Set up a repo's overlay | `vsetup` |
| Improve the playbooks from how they were used | `vretro` |

When none fits, say so and work normally; note the gap in the run record so `vretro` can see it.

## Start of every run

1. **Announce.** First line: `Playbook: <name> — <one-line reason>` so the user can redirect.
2. **Load the overlay.** Find the repo root (`git rev-parse --show-toplevel`). Read, if present:
   - `.vocs/playbooks/` in the repo (committed; the repo's rules),
   - `~/.vocs/playbooks/` (personal).
   Same file names in both; **repo beats personal beats bundled**. Files:
   `feature-map.md`, `standards.md`, `merge.md`, `formal/*.md`, `overrides/<skill>.md`.
3. **Overrides.** If `overrides/<this skill>.md` exists, follow it instead of this skill's body
   (keep these vcore rules unless the override says otherwise).
4. **No overlay?** Continue with bundled defaults, infer commands from the repo's docs
   (AGENTS.md, CLAUDE.md, CONTRIBUTING, package scripts), and suggest `vsetup` once in the report.

## Shared vocabulary

Before any v* phase, including standalone use, find the task's repo root (`git rev-parse
--show-toplevel`). Read `docs/GLOSSARY.md` from that checkout if present. If absent, continue with
repo terminology; don't create a glossary just to run a phase. Standalone building blocks use this
section without starting a separate playbook run or writing a second run record.

- Use preferred terms in questions, specs, slice handoffs, tests, review findings and reports.
  Give delegates the glossary path in their checkout and any newly settled terms relevant to their
  task. Existing UI labels and identifiers are evidence, not an invitation to rename them.
- Check code and docs before asking. If competing meanings change the outcome and the repo
  doesn't settle them, ask the user in the deciding phase; don't silently redefine a term.
- When a durable term or distinction is settled, the task owner adds or updates its short definition
  in the same change, before handing off the work. Note confusing aliases and link to existing docs
  for details. Give one slice ownership if builders run in parallel. Read-only phases flag drift
  for the owner. No glossary edit for one-off wording or unsettled decisions.
- The glossary owns vocabulary, not behavior or verification. Specs and the repo's rules still
  govern behavior; the feature map still governs proof. Flag conflicts rather than using the
  glossary to override either.

## Gates — when to stop for the user

Stop only for:
- decisions that are the user's: grill and spec sign-off (`vfeature` large), the visual pick
  (`vredesign`), anything a playbook marks **gate**;
- anything irreversible or outward-facing: force-push to a shared branch, deleting branches or
  data you did not create, deploys, messages to people, merging when `merge.md` says hold;
- 3 failed fix rounds on the same slice, or a bug that won't reproduce.

Everything else runs to done. Facts are yours to look up (code, history, docs, tests); never ask
the user something you can find out.

## Asking

One question at a time. Use the harness's question tool when it has one, prose otherwise. Every
question carries: a recommended option (first, marked), what is at stake if it's wrong, and
whether it can be undone later.

## Evidence

- A claim about behaviour needs a command you ran and its result, or a cited line.
- Never report a skipped, filtered-out or uncollected test as passing.
- Name what you could not verify and why.

## Run record

At the end of every run (merged, held, escalated or abandoned), append one JSON line to
`<repo>/.vocs-code/playbooks/runs.jsonl`. Create the folder if needed, and make sure
`.vocs-code/` is listed in `.git/info/exclude` first (append it if missing; never commit it).

```json
{"ts":"<ISO>","playbook":"vbugfix","trigger":"command|auto","size":"small|large|n/a","harness":"<name>","model":"<id>","gates":["<gate asked>"],"slices":1,"reviewRounds":1,"verdicts":["VERIFIED"],"escalations":[],"overridesUsed":[],"outcome":"merged|held|escalated|abandoned","pr":"<url or null>","note":"<one line, e.g. a gap>"}
```

## Report

End with a short report: **Task**, **Done**, **Files**, **Verification** (exact commands and
results; unverified items named), **PR**, **Notes**. Use the repo's own format if `merge.md` or
its AGENTS.md defines one.

Credits: [CREDITS.md](CREDITS.md).
