# Benchmark checklist

Any performance claim ("2× faster", "saves 300 ms", "uses 40% less memory") must pass this before it
goes in a PR or report.

## Before running

- **Write the claim down first** — the number you expect and why. A claim written after the run
  bends to fit the run.
- **Read the measurement script** before trusting it: what it times, what it skips, warm-up.
- **Check the machine:** other heavy processes (builds, test runs, indexers, antivirus scans) skew
  results. If it's busy, interleave runs or wait.
- **Profile in a run you don't report;** profiling changes timing.

## The seven questions

1. **Why not double?** Explain the size of the number from first principles. If you can't say why
   it isn't twice as big (or half), you don't understand it yet. Amdahl: removing a step that is
   10% of the work gives at most ~11% speedup.
2. **Was it tuned?** Were settings, data or the harness adjusted until it looked good? Report the
   untuned run too.
3. **Physical limits.** Does it beat what the hardware, network or algorithm allows? Then something
   is being skipped. Check whether the load generator saturated first.
4. **Errors.** Did any run error, time out or return less data? A fast failure is not a speedup.
5. **Reproduces.** Alternate A/B runs (not all A then all B), at least 5 each; report the spread,
   not just the best.
6. **Matters end to end.** Does the gain survive in the user-visible flow?
7. **The work happened.** Confirm the measured path did the work (output checked, counts match),
   not a cache hit or an early exit.

A one-run ballpark is acceptable for a rough estimate if it says so and still answers 4 and 7.

## Report

Verdict first, then the number, runs, range, and the limiter (what bounds it). If you can't name the
limiter, the result is inconclusive.
