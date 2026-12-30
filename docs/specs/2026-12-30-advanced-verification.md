# Advanced verification

Status: approved scope, later stage · 30 December 2026 · part of [Native background review](2026-12-30-native-review.md) · slices S18–S23

Find a defect while the builder can still fix it cheaply. Five techniques, each for another kind of mistake. Each is optional per project and is added step by step beside ordinary tests, never instead of them.

**Every check declares** what triggers it, tool and version, expected work, result format, time budget and the evidence it leaves. The trusted policy says which are required. New required checks, and anything in `.vstack/` or CI, need the owner's approval first.

**Now:** 16 `formal.*` suites with fixed seeds and limits. They are bounded simulations, not proofs, and the app has to say so.

## S19 · Properties of the controller

*Can a late review ever approve a newer candidate?*

Model the controller, not the app: two jobs, two revisions each, two controller processes, one target; with a late result, a moved branch, a restart, a cancel and a lost answer after a successful write.

| Has to hold | The counterexample it should find |
| --- | --- |
| Every write uses current rights and the expected target | A process that lost its lease wakes up and writes |
| Approvals cover the candidate that lands | Revision 2 replaces revision 1 while its approval is on the way |
| A cancel before the write prevents it | A queued retry ignores the cancel |
| An unclear result is looked up | The answer is lost and the change is integrated twice |

First with fast-check, which is already a development dependency, against the real TypeScript controller. [TLC](https://docs.tlapl.us/using:tlc:start) explores a finite model completely, but is a new tool and needs Java: only with approval.

Whichever is used: take the revision check out of a throwaway variant and require a counterexample. Put it back, and replay the sequence as a test of the real controller. Keep model, assumptions, limits, version, number of states and trace. An unfinished search is inconclusive. If one claim needs a real proof, record theorem, assumptions and checked steps separately, for example with [TLAPS](https://proofs.tlapl.us/doc/web/content/Home.html). A model still has to be compared with the code.

## S18 · Would the tests notice?

*Do the tests catch a plausible mistake, even if they run every line?*

On a throwaway copy, starting from a green run, change one decision at a time and record which test and assertion caught it.

| Change | Has to fail |
| --- | --- |
| Leave out the comparison of reviewed and current head | A late result of an old revision |
| Take any finished check for a passed one | A suite that ends with zero tests |
| Ignore that a job is paused | A follow-up after you paused it |

- Begin with a small hand-picked list for critical decisions. Every one that is required and applies must be caught.
- [StrykerJS](https://stryker-mutator.io/docs/mutation-testing-elements/mutant-states-and-metrics/) then looks more widely, as advice. It is a new development tool: approval first.
- A survivor may be a missing assertion, code no test reaches, or a change without effect. The last kind is reviewed before it is left out.
- Timeouts, compile errors and runner failures aren't catches. Zero mutants can't satisfy a required check. Always show the total.
- Begin with changed decision code. [Incremental runs](https://stryker-mutator.io/docs/stryker-js/incremental/) only where their inputs are valid, and a clean full run regularly.

## S20 · Timing faults you can replay

*Can we repeat a race that only happens at a restart?*

Tests control time, tasks, process ends, storage and Git answers. Example: start a builder, hold back the acknowledgement, restart, let recovery look, deliver the acknowledgement twice. One job owns the work, the second acknowledgement does nothing, the card ends up right, and you can still cancel.

- Known bad sequences run for every change that concerns them. More are explored within a fixed budget.
- A failure saves fixture, seed, generator version, order, replay path, injected events and states. It is shortened and becomes a permanent test. A seed alone isn't enough if a real clock, process or network plays a part.
- Tools: fast-check's [scheduler](https://fast-check.dev/docs/guides/detect-race-conditions/your-first-race-condition-test/) and [model commands](https://fast-check.dev/docs/guides/model-based-testing/). Real Electron restart tests stay beside them.
- Counted: sequences explored, failures replayed, failures the model missed.

## S21 · Faster or slower?

*Did this slow down something you do often?*

Prebuild base (A) and candidate (B) as release builds. Same cleaned transcript, same window, same quiet computer, state reset between runs, warm-up controlled. Run A, B, B, A as a block, repeat, and begin every other block with B.

Example, 95th percentile frame time: 20, 24, 23, 21 ms. A averages 20.5, B 23.5, so B is about 14.6% slower **in this block**. One block decides nothing.

Fixed beforehand: metric, accepted slowdown, fewest samples, confidence method, most repetitions. With a limit of 5%: fail if the lower bound is above 5%; pass if the upper bound is within it; otherwise **inconclusive** at the end of the budget. Nothing is repeated until it looks better.

Start-up, latency, peak memory and hardware counters are separate, and counters are used only where the runner has them. Compare the same hardware, power mode and tools. Keep raw samples and machine data, and calibrate again after a change of platform. AI work pauses during a measurement. [Why interleaving helps](https://github.com/google/benchmark/blob/main/docs/random_interleaving.md).

## S22 · Real work on every system

*Did every required test really run on the right build?*

The expected matrix is made from the trusted policy before the start. Each cell reports candidate, system and architecture, suite, shard, tests run and skipped, result and artifact. A packaged smoke test names the package it opened. An exit code of zero isn't enough.

| System | Result | Then |
| --- | --- | --- |
| Linux | All shards passed | Satisfied |
| Windows | Recovery and packaged start passed | Satisfied |
| macOS | Finished, zero tests | Held until a valid run |

GitHub [counts a skipped job as successful](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-jobs-with-conditions). So one closing check looks at every [job's outcome](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax) and the whole matrix, and the controller holds if that check is missing. Missing, cancelled, stale, doubled or mismatched reports fill no cell. An exclusion is written down with its reason beforehand; a failed run can't declare itself not applicable.

**Now** the wider tier has three offline shards on Ubuntu, four Windows E2E shards, Windows ownership and recovery, and a packaged smoke test. There is no macOS run in `ci.yml`. Today's required checks stay while macOS data is collected on an isolated target. A check becomes required only after capacity, repeatability and failure handling were shown, and with approval. A nightly run never makes up for a check that was required before the merge.

## Project adapters

S23. The host's contract stays the same; an adapter per language finds and runs approved checks. These are possibilities. None is installed silently, and each new dependency needs approval.

| | TypeScript, Electron | Rust | Python |
| --- | --- | --- | --- |
| Static | TypeScript, Oxlint (here now) | Cargo check, Clippy | Ruff, a type checker |
| Tests | Vitest, Electron E2E (here now) | Cargo test | pytest |
| Mutation | StrykerJS | cargo-mutants | mutmut |
| Properties, schedules | fast-check (here now) | proptest, Loom, Turmoil | Hypothesis |
| Explicit properties | Finite models, TLA+ | Kani | CrossHair |
| Benchmarks | Existing suites | Criterion | pyperf |

An adapter reports whether the tool is there, its version, platforms, inputs, parser and cost. Tools give different guarantees, and the app says which. A missing optional tool is a visible gap, a missing required one holds. A project with only documents, or in another language, still gets review and visibility.

## Acceptance

| ID | Try | Expected | Slice |
| --- | --- | --- | --- |
| Q07 | Leave out one system's shard, or send another's report twice | The closing check refuses it | S22 |
| Q09 | A noisy result on both sides of the limit | Inconclusive at the cap. No picking of runs | S21 |
| Q10 | Take a stale-head check out of a throwaway variant | Mutation or model finds it, with a replay | S18, S19 |
| Q11 | A lost acknowledgement across a restart, replayed | The same sequence, and one start | S20 |
| N22 | An adapter's tool is missing, or finds no tests | A visible gap if optional, held if required, never a pass | S23 |

Q08, reuse after a shared dependency changed, belongs to S17 in the [slice plan](2026-12-30-native-review-slices.md).
