---
name: vredesign
description: Use when existing UI should look or behave differently - restyle, rework, rethink a layout, a panel or a flow. Shows 2-3 structurally different directions as real-app screenshots beside the current version, waits for the user's pick, then builds it properly with E2E upkeep, verify, review and merge.
---

# vredesign — redesign UI

Read `../vcore/SKILL.md` first and follow it. Taste changes go through this playbook, not through a
series of small fix PRs.

## 1. Look back, then capture "before"

- Check what was already tried or rejected for this area (the project's decision records or wiki,
  earlier redesign PRs) so you don't offer it again.
- Screenshot the current UI in the real running app, in every mode or theme the change touches (the
  overlay's `feature-map.md` names the recipe; otherwise the repo's E2E or a scripted drive). Seed
  realistic data so the shots are honest.

## 2. Directions

On a throwaway branch `prototype/<slug>`, build **2–3 directions** — see
[directions.md](directions.md) for what makes them genuinely different and how to build them cheaply.
Capture each like "before": same data, same window size, same modes.

## 3. Gate: the pick

Show "before" and each direction side by side, with one line on the idea behind each and its
trade-off. Recommend one. Wait for the user to pick, mix, or ask for another round. **The pick
approves the visual direction**; the finished build needs another look only if it ends up differing
from the pick in a way the user would notice.

## 4. Build it properly

- Start a real branch from the base, not from the prototype.
- Rebuild the chosen direction to production quality.
- E2E upkeep ships with the change: update every suite that drives what moved; a new user-visible
  flow gets a new suite.

## 5. Finish

`../vverify/SKILL.md` (screenshots of the final build are L2 evidence; compare against the pick) →
`../vreview/SKILL.md` → `../vmerge/SKILL.md`. The PR carries the before/after shots **and** the
rejected directions' screenshots, so the explored options stay on record. Delete the prototype
branch after the real PR merges.
