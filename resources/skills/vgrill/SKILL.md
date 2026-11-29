---
name: vgrill
description: Vocs Code interview. Use when a plan, feature or design has open decisions, or the user says "grill me". Asks one question at a time, each with a recommended answer, the stakes and whether it can be undone, looks up facts itself, and ends with numbered settled decisions.
---

# vgrill — settle the decisions

Read the **Shared vocabulary** section of `../vcore/SKILL.md` before starting.

Goal: shared understanding with no open decisions, written as a numbered list.

## Facts vs decisions

- **Facts** (what the code does, what exists, what a dependency supports, what history says) are
  yours. Look them up — code graph, wiki, session history, docs, the code itself. Use a fresh
  subagent for a wide search so it doesn't block the conversation. Include the glossary path if
  present and any newly settled terms relevant to the search.
- **Decisions** (what should happen, trade-offs, scope, naming the user cares about) are the
  user's. Only these become questions. Clarify a term with the user only if its meaning changes
  behaviour and the repo doesn't settle it.

## The design tree

Keep a private list of open decisions and what each depends on. The next question is always one
whose prerequisites are settled — start at the root (scope, shape) and work toward details. When
an answer opens new branches, add them.

## Each question

- One question per turn. Use the harness's question tool when it has one (2–4 options; the user
  can always type their own), prose otherwise.
- Option 1 is your recommendation, marked "(Recommended)", with the reason.
- Each option says what happens if chosen; the question says what is at stake and whether it is
  reversible later.
- Make the question stand on its own: name the thing you are asking about and the settled
  context it depends on.
- If the answer is ambiguous or adds a twist, restate your reading and, if it changes the
  outcome, confirm it before moving on.

After each answer, say `Settled N: <decision>` in one line, then ask the next question. Do not
re-ask settled points.

## Defaults instead of questions

When a point has an obvious conventional answer, don't ask — state it as a default in the summary
so the user can object.

## Ending

Stop when the tree is empty. Output:
1. **Settled decisions** — numbered, one line each, outcome terms. Include agreed terms and what
   they mean so the task owner can record durable definitions in the same change.
2. **Defaults** — what you assumed without asking.
3. **Out of scope** — what was explicitly excluded.

Hand that to `../vspec/SKILL.md` when the calling playbook needs a spec.
