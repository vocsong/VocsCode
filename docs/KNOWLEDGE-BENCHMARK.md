# Knowledge and Memory benchmark: Vocs Code

Reference results from the opt-in offline benchmark. Run it with
`node scripts/benchmark-knowledge.mjs` (`--help` for options) from a non-shallow clone that has the
benchmark commits in local Git history, on an idle machine. The method is in
`tests/knowledge-benchmark.integration.test.ts`, `tests/knowledge-benchmark-history.integration.test.ts`
and the [fixed probes](../tests/fixtures/knowledge-benchmark.ts). Do not use test-suite duration as
query latency.

## Reference results

Measured on Windows x64 (build 26200), Core i7-14700K, 63.8 GiB RAM, Node 22.23.5, Electron 44.2.0
and bundled Graphify 0.9.115. The measured application code was at
[`1aa05bb`](https://github.com/vocsong/VocsCode/commit/1aa05bb30c11c2adf8b83ba7d0b3b2a00e975bfa).
These timings are a baseline for this machine and workload, not product targets.

### Indexing and restart

| Operation | Measured result | Work done or avoided |
| --- | ---: | --- |
| First graph citation, no derived cache | **117.9 s** median (108.0–132.8 s, 3 runs) | 1,078 tracked paths in the reference; 10,671 graph nodes, 37,335 edges, 12.5 MiB graph cache |
| First graph citation after unchanged restart | **123 ms** median (123–141 ms, 3 runs) | Same persisted graph timestamp in all three pairs |
| First fresh citation after a four-path HEAD change | **131.0 s** (1 run) | Old graph remained available as stale while the new revision was indexed |
| Cold transcript index ready | **482.6 ms** median, 2,344.2 ms maximum (8 runs) | 56 full transcript reads per boot |
| Unchanged warm transcript index ready | **13.5 ms** median, 17.0 ms maximum (8 runs) | 0 full transcript reads and the same expected search hits |

A separate history-only run reproduced the **56 → 0** reads and a **257.9 → 7.7 ms** median
improvement; wall-clock times varied even on this host.

### Retrieval versus Git

| Warm search arm | p50 / p95 (80 requests) | Rank 1 (16 queries) | Top 3 (16 queries) | Exact symbols, top 3 | Design questions, rank 1 / top 3 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Ranked `git grep` over code and docs | 48.59 / 293.05 ms | 10/16 | 13/16 | 8/8 | 2/8 / 5/8 |
| Evidence with an empty wiki | **7.57 / 12.39 ms** | 8/16 | 8/16 | 8/8 | 0/8 / 0/8 |
| Evidence with five curated pages | 12.86 / 16.66 ms | **13/16** | 13/16 | 8/8 | **5/8 / 5/8** |

Rank was stable across all repeats. Mean reciprocal rank at 3 was 0.688 for Git, 0.500 for
empty-wiki Evidence, and 0.813 with the curated pages. The curated batch also had a single slowest
lookup of 847 ms; the p95 is not a ceiling. The 16 compiled packets used a median **349 estimated
tokens** (140–627) against a 1,500-token budget; none were truncated. This is packet size, not a
reduction in provider usage.

The top-three counts for Git and populated Evidence are equal, but their hits differ. Evidence
should complement source/doc search, not replace it.

| Design question, abbreviated | Git rank | Empty wiki | Curated wiki |
| --- | ---: | ---: | ---: |
| Why does the terminal command survive a reload? | 1 | — | 1 |
| Why do Zen pins persist? | 5 | — | 1 |
| When does a split pane clear the not-viewed badge? | 3 | — | 1 |
| Does a repository MCP definition enable the server? | 1 | — | 1 |
| Can the palette stay selected while colors follow the OS? | 4 | — | 1 |
| Why does the tray still show a background subagent? | 14 | — | — |
| How is large remote transcript output handled? | 3 | — | — |
| Can a Mission finish if all tests were skipped? | 3 | — | — |

`—` means no predeclared citation was returned, not necessarily zero results. Some unseeded
questions surfaced the unrelated MCP fixture page, which is a reason to verify the citation
rather than trust the first result. This was a small, known-answer retrieval check, not a held-out
accuracy study.

### Passive Local recall versus Off

| Metric | Off: ordinary history retained | Local: same history plus recall |
| --- | ---: | ---: |
| Distinct answerable probes with the key phrase returned | 3/7 | **7/7** |
| Word-clipped details recovered | 0/4 | **4/4** |
| False hits across the two negative controls | 0/2 | 0/2 |
| Tool-dispatch p50 / p95 (108 requests each) | 1.16 / 1.66 ms | 1.72 / 2.52 ms |
| Median serialized response | 516 bytes | 1,123 bytes |
| Full transcript reads / model calls during recall | 0 / 0 | 0 / 0 |

Both arms returned the same 84 history snippets; one extra note was redundant. This deliberately
stresses excerpt clipping. It shows an opportunity to save a follow-up lookup, not that every task
needs the extra context or that an agent will use fewer tokens overall.

## What to investigate next

1. **Profile commit refresh before optimizing warm queries.** Split the next run into Git snapshot,
   parser, and promotion/load phases. If unchanged files dominate, evaluate incremental reuse with
   a controlled one-file edit. Keep the prior revision visibly stale rather than withholding it.
2. **Measure downstream usefulness on held-out tasks.** Select new questions before writing wiki
   pages; include sparse and noisy projects. For token savings, compare the same model and prompts
   with recall on/off using sanitized fixtures, grade correctness independently, and log actual
   provider input tokens and turn time per correct answer.
