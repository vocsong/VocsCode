# Benchmark checklist

Any performance claim ("2× faster", "saves 300 ms", "uses 40% less memory") must answer all seven
before it goes in a PR or report:

1. **Why not double?** Explain the size of the number from first principles. If you can't say why
   it isn't twice as big (or half), you don't understand it yet.
2. **Was it tuned?** Were settings, data or the harness adjusted until the number looked good?
   Report the untuned run too.
3. **Physical limits.** Does the number beat what the hardware, network or algorithm allows? If so,
   something is being skipped.
4. **Errors.** Did any run error, time out or return less data? A fast failure is not a speedup.
5. **Reproduces.** Alternate A/B runs (not all A then all B), at least 5 each; report the spread,
   not just the best.
6. **Matters end to end.** Does the gain survive in the user-visible flow, or is it lost in a step
   that dominates?
7. **The work happened.** Confirm the measured path actually did the work (output checked, counts
   match), not a cache hit or an early exit.
