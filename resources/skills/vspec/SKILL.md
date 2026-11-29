---
name: vspec
description: Writes settled decisions up as one Markdown spec in the repo - behaviour, test seams, prior art, out of scope and a slice checklist. Synthesises only and asks no new questions; open gaps go back to vgrill. Called after a grill or when asked to write up a spec.
disable-model-invocation: true
---

# vspec — write the spec

Apply the overlay rules in `../vcore/SKILL.md` (including `notes/vspec.md` and `overrides/vspec.md`).

Synthesise; do **not** interview. Everything comes from the settled decisions and the conversation.
A gap that is a real decision goes under **Open** and back to `../vgrill/SKILL.md` before sign-off;
don't invent an answer.

## Where

`docs/specs/<YYYY-MM-DD>-<slug>.md`, unless the overlay's `standards.md` names another place. One
file per feature. It is committed with the first slice's PR (or its own PR).

## Shape

```markdown
# <Feature name>

Status: draft for sign-off · <date>

<Two or three sentences: the problem and the outcome.>

## Settled decisions
1. …

Defaults: …

## Behaviour
What the user can do and see when this is done, as testable statements, in the project's own
vocabulary. Describe behaviour and interfaces, not file paths or line numbers (they rot).

## Test seams
For each behaviour: the seam where a test catches it (highest existing seam, ideally one), what it
catches and what it misses, and the verification layers the feature map requires.

## Prior art
Existing tests, modules or features the builder should copy or extend (names, not line numbers).

## Slices
(from ../vslice/SKILL.md: ids, dependency graph, file ownership, checklist — the only section where
file paths belong)

## Out of scope
- …

## Open
- … (only while a gap still needs a user decision; empty at sign-off)
```

Keep it tight: a long spec is a sign of decisions still hiding in prose.
