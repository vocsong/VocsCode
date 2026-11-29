---
name: vverify
description: Use before review or merge, or when asked to prove a change works. Takes the required layers (static, tests, runtime, formal) from the repo's feature map, proves each with saved logs, has an independent verifier on another model family re-run the proof, and records a verdict keyed to git patch-id.
---

# vverify — prove it works

Read `../vcore/SKILL.md` for state-file locations and evidence rules.

## 1. Which layers

1. Require a clean tree: `git status --porcelain` empty. The patch-id only covers committed
   changes, so uncommitted edits would go unverified.
2. Get the diff against the base: `git diff --name-only $(git merge-base origin/<base> HEAD)`.
3. Match the paths against the overlay's `feature-map.md`. Every matched area lists required layers
   and the exact commands that clear them. **Clear every required layer; you may add layers, never
   drop one.** The map may name a stand-in as the L2 proof (a simulator, a browser suite) where the
   real thing must not be driven — that stand-in is the proof.
4. No feature map: L0 always; L1 for any behaviour change; L2 for anything user-visible; say in the
   report that the layers were inferred.

## 2. The ladder

| Layer | Proof |
| --- | --- |
| **L0 static** | Typecheck, lint, build. Never the only proof of behaviour. |
| **L1 tests** | Tests at the named seams — rules below. |
| **L2 runtime** | The real app, CLI or API on the surface the change touches — [runtime.md](runtime.md). |
| **L3 formal** | The area's check in `formal/<area>.md`, only where the feature map requires it. Run its recheck command; a new area goes through `../vformal/SKILL.md`. |
| **Measurement** | Any performance number passes [benchmark.md](benchmark.md). |

**L1 rules**
- Red first where a meaningful seam exists: one test, then the code that makes it pass, then the
  next — never all the tests first.
- **Prove the regression test bites:** run it against the code before the fix (e.g.
  `git show origin/<base>:<file> > <file>`, run, restore) and record that it failed for the right
  reason. A test that never failed proves nothing.
- Mocks only at system boundaries. Expected values come from an independent source, never
  recomputed by the code under test.
- Bug fixes and behaviour changes always get a regression test. If no meaningful test is possible,
  skip L1 and say why; the other mapped layers still apply.
- A skipped, filtered-out or uncollected test is not a pass; neither is an empty selection.

## 3. Builder proof

Run every required layer, saving each command's full output under the state folder's `logs/`.
Write `evidence/<branch-key>.md`: head SHA, base SHA, each command, exit status, the decisive output
lines, log paths, screenshot paths, the fails-before proof, and anything not verified with the
reason.

## 4. Independent re-run

A different agent re-runs the proof without trusting the builder's report — see
[independent.md](independent.md) for picking a verifier on a **different model family**, briefing
it, and what it can and can't run (sandboxes often can't launch GUI apps).

## 5. Verdict

- **VERIFIED** — every required layer re-ran green.
- **NOT VERIFIED** — a check failed on the change; back to the builder with the failing command and
  output.
- **INCONCLUSIVE** — a layer could not be run or proven (missing runtime, credentials, platform, or
  a sandbox that can't launch the app). Name exactly what is missing. Don't loop on it: `vmerge`
  opens the PR and holds it with the gap named. If the builder ran that layer outside the sandbox,
  record it as builder-only.

Record it, keyed to the patch:

```bash
base=$(git merge-base origin/<base> HEAD)
git diff "$base" HEAD | git patch-id --stable
```

Write `verdicts/<branch-key>.json`:
`{"verdict":"VERIFIED","patchId":"…","head":"<sha>","base":"<sha>","layers":{"L0":"verified","L1":"verified","L2":"builder-only"},"verifier":"<harness>/<model>","sameFamily":false,"evidence":"<path>","ts":"…"}`.

**Staleness:** before merge, recompute the patch-id. Same → the verdict stands (a clean rebase keeps
it). Different → the slice's code changed; re-verify. If the base moved and changed files this
patch touches or calls, re-run L0 and the focused L1 tests on the rebased result even when the
patch-id matches — a clean rebase is not semantic safety.
