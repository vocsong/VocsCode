---
name: vbugfix
description: Vocs Code bug-fix playbook. Use when something is broken, wrong, flaky, crashing or regressed. Reproduces first, tests hypotheses, fixes the root cause behind a failing regression test, then verifies, reviews and merges. Escalates with evidence if the bug won't reproduce.
---

# vbugfix — fix a bug

Read `../vcore/SKILL.md` first and follow it.

## 1. Reproduce — the gate before any theory

Run one command (a test, a script, a scripted app run) and show it failing **on this symptom**.
Do not form hypotheses before you have seen it fail. Check session history and recent commits
for the same symptom first; it may already be explained.

**Won't reproduce?** After a bounded attempt (tests, running app, logs, history), stop and bring
the user: what you tried, ranked hypotheses, and exactly what information would unblock it. You
may propose a diagnostics-only PR (extra logging or assertions) for approval. No fix ships for a
bug nobody has seen fail.

## 2. Minimise

Shrink the reproduction until every remaining step matters. Keep the command; it becomes the
regression test or its seed.

## 3. Hypotheses

Write 3–5 falsifiable hypotheses, each with the observation that would kill it. Test the cheapest
first. Instrument with tagged logs — `[DEBUG-<4 random chars>]` — so cleanup is one search.

After **2 failed fixes**, stop patching: write down the premise those fixes shared and test the
premise itself.

## 4. Root cause, then fix

- Write the regression test first and watch it fail for the right reason (L1, `../vverify/SKILL.md`).
- Fix the cause. A guard counts as a fix only when the state it handles is legitimate; otherwise
  find out why the state exists.
- Remove every `[DEBUG-…]` line.

## 5. Finish

`../vverify/SKILL.md` → `../vreview/SKILL.md` → `../vmerge/SKILL.md`.

The PR says: the symptom, the root cause in one or two sentences, why the fix addresses the cause,
and the regression test that now passes.
