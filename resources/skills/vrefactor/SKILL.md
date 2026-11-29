---
name: vrefactor
description: Vocs Code refactor playbook. Use when the user wants to restructure, simplify, extract, rename, deduplicate or migrate code without changing user-visible behaviour. Pins behaviour first, states the intended gain, and merges only if pins stay green and the gain shows; otherwise reverts.
---

# vrefactor — change structure, not behaviour

Read `../vcore/SKILL.md` first and follow it.

## 1. State the gain

Before touching code, write the concrete improvement you are after, in terms the diff can show:
fewer layers, a deleted API, simpler call sites, less code, one owner instead of two. "Cleaner" is
not a gain.

## 2. Pin behaviour

Write characterization tests around the code you will move so any behaviour change fails loudly.
Typecheck and lint are not pins. Run them green on the unchanged code first.

## 3. Shape the work

- **Contained** — one PR.
- **Wide** (many callers or modules) — expand → migrate → contract: add the new shape beside
  the old, move callers in batches sized by blast radius, then delete the old shape. Each batch is
  a slice; use the large path of `../vfeature/SKILL.md` steps 3.4–3.6 to run them.

## 4. Change

Keep behaviour identical. Resist adjacent fixes; note them for the report instead.

## 5. Check the bar

- All pins and the layers the feature map requires stay green.
- The gain from step 1 is visible in the diff. If it isn't, **revert** rather than ship a
  sideways move, and say so in the report.

## 6. Finish

`../vverify/SKILL.md` → `../vreview/SKILL.md` → `../vmerge/SKILL.md`. The PR states the gain and
shows it (e.g. lines, layers or APIs before and after).
