---
name: vspec
description: Vocs Code spec writer. Use after a grill, or when the user asks to write up a spec, to turn settled decisions into one Markdown spec file in the repo with behaviour, test seams, out-of-scope and a slice checklist. Synthesises only; asks no new questions.
---

# vspec — write the spec

Read the **Shared vocabulary** section of `../vcore/SKILL.md` before starting.

Synthesise; do **not** interview. Use the settled decisions and the conversation, and reuse
preferred glossary terms. If you find a gap that is a real decision, including a term whose
unsettled meaning changes behaviour, list it under **Open** and tell the calling playbook;
don't invent an answer.

## Where

`docs/specs/<YYYY-MM-DD>-<slug>.md`, unless the overlay's `standards.md` names another place.
One file per feature. It is committed with the first slice's PR (or its own PR).

## Shape

```markdown
# <Feature name>

Status: draft for sign-off · <date>

<Two or three sentences: the problem and the outcome.>

## Settled decisions
1. …

Defaults: …

## Behaviour
What the user can do and see when this is done, as testable statements. Describe behaviour and
interfaces, not file paths or line numbers (they rot).

## Test seams
For each behaviour: the seam where a test catches it (highest existing seam, ideally one), what
it catches and what it misses, and the verification layers the feature map requires.

## Slices
(from ../vslice/SKILL.md: ids, dependency graph, checklist)

## Out of scope
- …

## Open
- … (only if a gap needs a user decision)
```

Keep it tight: a long spec is a sign of decisions still hiding in prose.
