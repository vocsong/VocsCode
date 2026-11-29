# Building and tightening the feedback loop

A bug fix is only as good as the loop that shows it failing. Pick the cheapest loop that reproduces
**the user's exact symptom**, then tighten it.

## Ways to get a red loop

1. **A failing test** at the nearest seam that shows the symptom.
2. **A script** that drives the real entry point (CLI, API call, IPC request) with the bad input.
3. **A scripted app run** (E2E suite, CDP/Playwright script) for UI-only symptoms.
4. **Replay a captured trace** — a saved request, transcript, log or event stream fed back in.
5. **A differential loop** — run old and new (or two implementations) on the same input and diff.
6. **Bisection** — `git bisect run <loop>` when it worked before.
7. **A property or fuzz loop** — random inputs until the invariant breaks; keep the seed.
8. **Stress** — loop the trigger many times, add concurrency or load, for timing and flakes.
9. **A minimal clone** — the smallest program that shows the same failure in isolation.
10. **A guided manual loop** — when a human step is unavoidable, a script that walks the person
    through it and records the result, so each run is identical.

## Tighten it

- **Faster:** cut setup, run one case, reuse a built artifact.
- **Sharper:** assert the exact symptom, not "something failed".
- **Deterministic:** pin seeds, time, ordering and environment; isolate shared state.

## Done when (all four)

- It is red on the user's exact symptom.
- It is deterministic (same result every run).
- It is fast enough to run after every change.
- It runs without a human — or, when a human step is truly unavoidable, a guided script makes every
  run identical and the evidence says the loop is manual.
