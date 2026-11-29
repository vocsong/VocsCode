---
name: vredesign
description: Vocs Code UI redesign playbook. Use when the user wants to restyle, rework or rethink how existing UI looks or behaves. Shows 2-3 directions as real-app screenshots beside the current version, waits for the user's pick, then builds it properly with E2E upkeep, verify, review and merge.
---

# vredesign — redesign UI

Read `../vcore/SKILL.md` first and follow it.

## 1. Capture "before"

Screenshot the current UI in the real running app, in every mode or theme the change touches
(the overlay's `feature-map.md` names the recipe; otherwise use the repo's E2E or a scripted
browser/app drive). Seed realistic data so the shots are honest.

## 2. Directions

On a throwaway branch `prototype/<slug>`, build **2–3 genuinely different directions** — not
three shades of one idea. Keep them cheap: enough code to screenshot, nothing more.

Capture each direction the same way as "before", same data, same window size.

## 3. Gate: the pick

Show "before" and each direction side by side, with one line on the idea behind each and its
trade-off. Recommend one. Wait for the user to pick, mix, or ask for another round.

## 4. Build it properly

- Start a real branch from the base, not from the prototype.
- Rebuild the chosen direction to production quality.
- E2E upkeep ships with the change: update every suite that drives what moved; a new
  user-visible flow gets a new suite.
- Delete the prototype branch after the real PR merges.

## 5. Finish

`../vverify/SKILL.md` (screenshots of the final build are L2 evidence; compare against the pick)
→ `../vreview/SKILL.md` → `../vmerge/SKILL.md`. Put the before/after shots in the PR.
