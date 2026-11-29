---
name: vformal
description: Vocs Code formal-verification builder. Use when an area with a stateful or concurrent protocol (lifecycle, sync, permissions, queues, retries) should get an L3 check, or the feature map requires one that doesn't exist yet. Picks a property and tool, proves the check catches a broken variant, and registers a recheck command.
---

# vformal — add an L3 check for one area

Read the **Shared vocabulary** section of `../vcore/SKILL.md` before starting.

## 1. Pick the property

Name one property that must always hold, in a sentence a reviewer can check: "a session never
returns to running after it is stopped", "an approval never executes after it was denied",
"every queued message is delivered exactly once". One property per check; add more later.

## 2. Pick the tool

- **Default: model-based property tests in the repo's own language** (TypeScript: `fast-check`
  model-based testing; Python: Hypothesis stateful testing; others: the closest equivalent).
  Generate random command sequences, run them against the real code and a tiny model, and assert
  the property after each step. Runs in the normal test suite. Adding the library is a dev
  dependency — fine unless the repo's rules say otherwise.
- **Escalate to TLA+** (TLC model checker) only when the protocol spans processes or machines
  (sync, relays, distributed queues) and exhaustive state search matters. Needs Java; keep the
  spec beside the code it models.

## 3. Prove the check can fail

Introduce a deliberate bug that breaks the property (in a scratch branch or behind a test-only
switch), and show the check catches it with a readable counterexample. A check that has never
failed proves nothing. Revert the bug.

## 4. Register it

Write `.vocs/playbooks/formal/<area>.md`:

```markdown
# <area>
Property: <one sentence>
Tool: fast-check model-based | TLA+
Paths: <globs that put a diff in this area>
Recheck: <exact command>
Broken-variant proof: <how it was shown failing, date>
```

and add L3 to the area's row in `feature-map.md`. Ship both in the same PR as the check.
