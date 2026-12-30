# Before and after speed comparison: Vocs Code

`scripts/benchmark-abba.mjs` answers one question: did this change make something slower? It compares two prebuilt versions, A (base) and B (candidate), and says faster, within the accepted slowdown, slower, or can't tell. The design is slice S21 of [Advanced verification](specs/2026-12-30-advanced-verification.md).

No reference results are published yet. A real result needs a quiet computer.

## Running it

1. Build both versions as release builds, each in its own folder.
2. Write a workload: a script that does the thing you want to time.
3. Write a plan.
4. Try the plan with `--dry-run`, then close other work, pause AI jobs, and run it.

```sh
node scripts/benchmark-abba.mjs --plan plan.json --dry-run
node scripts/benchmark-abba.mjs --plan plan.json
```

| Option | Effect |
| --- | --- |
| `--plan <file>` | The plan. Paths in it are relative to the plan file. |
| `--dry-run` | Run the warm-up and two blocks to prove the plan and workload work. The result is marked `valid: false`, and no speed is worked out. |
| `--restart "<reason>"` | Start over after an attempt that stopped before its first look. See [No second try](#no-second-try). |

| Exit code | Meaning |
| ---: | --- |
| 0 | Faster, or within the accepted slowdown |
| 1 | Slower |
| 2 | Could not start. Nothing was measured |
| 3 | No answer: can't tell, or a dry run. Never treat it as a pass |

### The plan

```json
{
  "name": "Scroll a long transcript",
  "a": "../base/out",
  "b": "../candidate/out",
  "workload": ["node", "scroll-workload.mjs"],
  "metric": "frame time",
  "unit": "ms",
  "statistic": "p95",
  "acceptedSlowdownPercent": 5,
  "minSamplesPerRun": 200,
  "confidence": 0.95,
  "minBlocks": 8,
  "maxBlocks": 32
}
```

All of these are required, so nobody inherits a limit they did not choose.

| Setting | Meaning |
| --- | --- |
| `metric`, `unit` | What one sample is. Lower must be better, and every sample must be above zero. |
| `statistic` | How a run's samples become one number: `mean`, `median`, `p95` (needs 20 samples) or `p99` (needs 100). |
| `acceptedSlowdownPercent` | The largest slowdown you accept, 0 to 100. |
| `minSamplesPerRun` | A run with fewer samples counts as failed. |
| `confidence` | 0.9 to 0.999, for the comparison as a whole. |
| `minBlocks`, `maxBlocks` | Even numbers from 6 to 200. Each block is four runs. |
| `warmupRuns` | Optional, 1 by default. Runs of each version before the first block. They are kept in the raw data and never counted. |
| `runTimeoutSeconds` | Optional, 300 by default. |
| `maxBusyPercent` | Optional, 10 by default. The comparison refuses to start when the processor is busier than this. |

Measure start-up, latency and memory in separate plans.

### The workload

The same command runs for both versions, each time in a new, empty folder. It gets two environment variables:

- `VOCS_BENCHMARK_BUILD`: the folder of the version to run.
- `VOCS_BENCHMARK_RESULT`: the file to write, as `{"samples": [16.6, 16.9]}`.

It must exit with code 0, close everything it started, and keep any profile or other state in the folder it starts in, so that no run inherits from the one before. Leave the first samples out yourself if the app needs time to settle.

## How the answer is reached

- **Order.** Each block runs A, B, B, A, and every other block starts with B. A computer that slows down steadily affects both versions equally.
- **One number per block.** The block's change is the average logarithm of its two B runs minus that of its two A runs. Blocks are what is counted, never single samples, because samples from one run are not independent.
- **Confidence.** A Student's t interval over the blocks.
- **Planned looks.** The result is examined only at `minBlocks`, at each doubling, and at `maxBlocks`. Every look gives chance another try, so the allowed error is split evenly between them. The comparison stops at the first look with an answer.

| The interval | Answer |
| --- | --- |
| Whole interval above the limit | Slower |
| Whole interval below zero | Faster |
| Upper bound at or below the limit | Within the accepted slowdown. B may still be a little slower |
| Anything else at `maxBlocks` | Can't tell |

**A failed run ends the comparison** as can't tell: a crash, a timeout, too few samples, or Ctrl+C. It is not dropped or repeated, because the version that crashes is often the one with the problem. The answer is also can't tell when a build, the workload or the power mode changed on the way.

## No second try

A comparison is identified by the content of both builds, the workload, the metric and the machine. Once it reached its first look it can't be run again, whatever the answer. Changing the limit, the confidence or the block counts does not make it a new question. To get another answer, change the code.

An attempt that stopped before its first look has no answer to dislike, so `--restart` may replace it, with the same plan. The old attempt and your reason are listed in the new result. A result also lists every other comparison of the same two builds, so trying several metrics is visible.

This stops accidents and quiet cherry-picking, not a determined person: results are ordinary files, and deleting them, or changing the workload slightly, gets around it. The workload's identity covers the files named in its command, not what they import.

## Output

Results are in `.vocs-code/benchmarks/<comparison>/attempt-<n>/` in the main checkout, shared by all worktrees. Dry runs are in `.vocs-code/benchmarks/dry-runs/`.

| File | Contents |
| --- | --- |
| `plan.json` | Written before the first run: the plan, the method, the planned looks, digests of both builds and the workload, and the machine (processor, memory, system, Node version, power mode). No computer or user name. |
| `runs.jsonl` | One line per run, in order, warm-up and failed runs included, with every raw sample and how busy the processor was before each block. |
| `result.json` | The answer, every look, earlier attempts and other comparisons of these builds. |
| `summary.md` | The same for people. |

Only one comparison runs at a time. If one was killed, delete the `benchmark.lock` the message names.

## Checking the computer

Copy a build to a second folder and compare it with itself. The result should be within the limit; if it is can't tell, the computer is too noisy for that limit or needs more blocks. Do this again after changing the hardware, system or Node version.
