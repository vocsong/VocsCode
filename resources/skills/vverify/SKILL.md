---
name: vverify
description: Vocs Code verification. Use before review or merge, or when asked to prove a change works. Picks the required layers (static, tests, runtime, formal) from the repo's feature map, proves each, then has an independent verifier on a different model family re-run the proof and records a verdict keyed to git patch-id.
---

# vverify — prove it works

Read the **Shared vocabulary** section of `../vcore/SKILL.md` before starting.

## 1. Which layers

1. Get the diff against the base: `git diff --name-only $(git merge-base origin/<base> HEAD)`.
2. Match the paths against the overlay's `feature-map.md`. Every matched area lists required
   layers and the exact commands that clear them. **Clear every required layer; you may add
   layers, never drop one.**
3. No feature map: L0 always; L1 for any behaviour change; L2 for anything user-visible; say in
   the report that the layers were inferred.

## 2. The ladder

| Layer | Proof | Rules |
| --- | --- | --- |
| **L0 static** | Typecheck, lint, build | Never the only proof of behaviour. |
| **L1 tests** | Tests at the named seams | Red first where a meaningful seam exists: watch the new test fail for the right reason, then pass. Mocks only at system boundaries. Expected values come from an independent source, never recomputed by the code under test. Bug fixes and behaviour changes always get a failing-first regression test. No meaningful test possible → skip L1 and say why. |
| **L2 runtime** | The real app, CLI or API on the surface the change touches | Scripted first (an E2E suite or script); a new user-visible flow gets a new suite. One-off manual driving (CDP, Cua, browser tools) counts only when a suite isn't sensible, and is labelled **manual**. Wrong surface or inconclusive is not a pass. Keep evidence: commands, results, screenshots for UI. |
| **L3 formal** | The area's check in `formal/<area>.md` | Only where the feature map requires it. Run the recheck command it names. New area → `../vformal/SKILL.md`. |
| **Measurement** | Any performance number | Must pass [benchmark.md](benchmark.md). |

A skipped, filtered-out or uncollected test is not a pass. Empty test selection is not a pass.

## 3. Builder proof

The builder runs every required layer and writes the evidence to
`<repo>/.vocs-code/playbooks/evidence/<branch>.md`: each command, exit status, the relevant output
lines, screenshot paths, and anything not verified with the reason.

## 4. Independent re-run

A different agent re-runs the proof without trusting the builder's report. Follow
[independent.md](independent.md) to pick a verifier on a **different model family** and brief it.
The verifier re-runs every command in the evidence file plus anything the feature map requires
that the builder missed, and does not edit source files.

## 5. Verdict

- **VERIFIED** — every required layer re-ran green.
- **NOT VERIFIED** — something failed; back to the builder with the failing command and output.
- **INCONCLUSIVE** — could not be run or proven (missing runtime, credentials, platform). Counts
  as not verified; the report names exactly what is missing.

Record it, keyed to the patch:

```bash
base=$(git merge-base origin/<base> HEAD)
git diff "$base" HEAD | git patch-id --stable | cut -d' ' -f1
```

Write `<repo>/.vocs-code/playbooks/verdicts/<branch>.json`:
`{"verdict":"VERIFIED","patchId":"…","layers":["L0","L1","L2"],"verifier":"<harness/model>","sameFamily":false,"ts":"…"}`.

**Staleness:** before merge, recompute the patch-id. Same → the verdict stands (a clean rebase
keeps it). Different → the slice's code changed; re-verify.
