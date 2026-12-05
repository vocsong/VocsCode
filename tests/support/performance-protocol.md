# S0 baseline and comparison protocol

Fixture, workloads and expected baseline counts: `performance-fixture.ts` and `performance-baseline.test.ts` (`VOCS_PERFORMANCE_EXPECT_BASELINE=1` turns on the baseline work-count assertions). The pin is `db7d6771f0b4f506047783a736428439cb25ac24`: copy the performance support files to a disposable checkout of it and run the test there. Use Git Bash and the repo's locked dependencies with Node 22 (SQLite support required).

- When a slice changes the boundary, run the **same fixture and logical workload** at the owning boundary on both revisions, recording the adapter versions and counter definitions. Do not use the old full-read composition as evidence of indexed page performance.
- For a strict-read variant the interrupted final JSONL line must not be silently accepted; S3 owns that assertion.
- The fixture is synthetic-only; hashing is not redaction.
- Trigger counts are not FTS shadow writes, filesystem syscalls, publisher visits, or elapsed times. Don't time the instrumentation as product latency.
- **Cold** means a new store/derived database or first read of freshly seeded data; **warm** means the same instance, unchanged transcript or settled search setup after boot. A warm read repeating baseline work is a result, not a failed warm-up.
- No claim about first paint, total startup work or physical disk cache. Vitest timing is not a measurement.

## Owning-slice seams (not measured by S0)

| Slice | Replay and observation point |
| --- | --- |
| S1 | 50/500 fixtures and the status/title/delete sequence. Count distinct IDs and visit multiplicity in the desktop `pushSessions` callback (each pass, not payload length), `SearchIndex.syncMeta` logical row mutations and the renderer slice's untouched row reference. |
| S2 / S4a / S4b | Feed normalized fixture deltas at manager ingress via scripted adapters. Count successful `SessionStore.appendTranscript` writes by item revision and `prepareAppend` completion / `onAppend` calls; track attempted and failed writes separately; count mutable owners at the `SessionStreamController`/adapter boundary, not fixture generator calls. |
| S3 | Replay JSONL and page requests via `sessions:transcriptPage`, including the live overlay and `seq`. Separate cold index construction from reused pages; count positioned file bytes and row decodes where the reader does them, not `page.items.length`. |
| S5 | Replay the two-item tail and 100 frames after each history size through the renderer session slice. Count visits to closed rows at the actual `groupTranscript`/find/usage seams and check row identity. Input length × frame count is not an observation. |
| S11 | Bind the same seed and inputs to the disposable startup → stream/settle → browse/page → quit/reopen workflow; use the owning-slice counters and separately measure first paint and usable renderer boot. |

## A/B handoff for elapsed-time comparisons

1. Before sampling, pin A and B SHAs, build mode, exact commands and harness versions, OS/CPU/storage, seed and input hashes, output digests, intended work-count deltas and the decision rule from the Spec. Same machine, locked dependencies, power/settings and workload; disposable profiles with scripted harnesses only.
2. Take at least five valid alternating `A,B` pairs per workload and cache condition, each in a fresh process and equivalently seeded separate profile; never reuse A's mutable profile for B. Use identical timing milestones and keep setup, digest verification and probes out of timed spans; if probes perturb timing, run a separate matched count pass. Record OS cache policy explicitly.
3. Keep every sample and error/skip. Reject pairs with mismatched outputs/inputs, early exits, missing work or different cache states; explain and replace invalid pairs rather than discarding slow valid runs. Summarize min–max, median, paired deltas and limiting work. Work-count target plus output parity is required; don't invent a new percentage threshold.
4. Keep full logs and portable verification records under the playbook state folder outside Git.
