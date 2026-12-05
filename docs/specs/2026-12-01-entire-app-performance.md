# Whole-app performance

Status: in progress — S0 merged, S1–S11 open · approved for implementation 2026-12-01

Cover all nine findings from the architecture review at `db7d6771`. Remove repeated work on the desktop's hot paths without changing what sessions, transcripts, or paired clients can see. The review counted work in source; it didn't measure latency.

## Settled decisions

1. All nine candidates are in scope. Land them independently, starting with the proof fixture and session index; user-visible performance is the goal, not replacing modules for their own sake.
2. Keep the normalized `SessionEvent` stream, on-disk session/transcript formats, and compatibility with existing paired clients. New caches and indexes are disposable, never the source of truth. Keep authorization, credentials, provider resume, and controlled-turn guarantees unchanged.
3. Gate on deterministic work counts **and** behavior parity. Compare representative cold startup and long streaming turns end to end; report elapsed times with spread, not as a promised speed-up. A repeatable regression must be explained and resolved before acceptance.
4. Consolidate Codex preflight within compatible launch contexts; never merge different child environments or pool credential-bearing helpers across starts. Keep the review's human hold on harness preflight; any change touching permission gating or secrets handling remains subject to the repository's separate hold.

Defaults: No new runtime dependencies, settings, or UI. Keep existing freshness and flush deadlines unless a required case demonstrates a tighter bound; never make old data look new. A cold index build or full export may read the full dataset. Failure to build a derived index cannot destroy the source data.

## Behavior and acceptance

| ID | Starting state and expected result | Owner |
| --- | --- | --- |
| PERF-01 | With 50 and 500 sessions, change one session, then delete it. The steady-state publisher visits only changed IDs and search mutates only affected rows (zero writes for fields search doesn't index); an unrelated renderer row retains identity. Usage bursts are coalesced consistently across harnesses, with the final total delivered; status, start/stop, and approval ordering still holds. Initial/recovery snapshots, removal, ordering, and replacement-pane selection match the old behavior. | S1 |
| PERF-01R | A current and a legacy web client connect to the same host. A single-session change sends one projected change, not the full list, to the current client; legacy clients still receive compatible snapshots. Negotiate delivery per connection. On a gap, reconnect, or host restart, reacquire a full snapshot and converge after updates or removals; a new client talking to an old host falls back to snapshots. No wider projections or view-only permissions. | S1R |
| PERF-02A | A scripted turn settles an assistant item, revises a tool item and goes idle, with a checkpoint and an injected write failure in variants. Each successful settled revision appends once, and search/passive-learning hooks see it once. A newer revision stays dirty until it is saved; failed writes remain observable and retryable under the current ownership rules. Stop, clear, rewrite, delete, and controlled-turn barrier races retain their recovery guarantees. | S2 |
| PERF-02B | A 20,000-item JSONL fixture includes repeated IDs, multibyte text, and an interrupted line. After index reuse, reads of up to 100 historical items decode only those items, with matching order, total, live overlay and sequence floor. Append, rewrite, fork, import, concurrent writes and external file replacement cannot leave stale pages. Search, execution analytics and PR-reference backfill observe the same revision identity; unchanged scans share the boot stamp observation and unstable scans retry. PR-reference scanning retains raw-mention semantics. Full transcript and strict housekeeping reads retain their respective semantics. | S3 |
| PERF-03 | In a disposable app, stalled analytics, search, gateway, remote reconnect or terminal screen hydration cannot hold first paint. First paint has settings and sessions; measure usable renderer boot separately. Restore tab metadata, order and selection without hydrating screens; first attach hydrates one screen and starts one shell, and untouched snapshots survive quit. Early operations wait only for the owning service or get the existing unavailable/error state. First append doesn't lose derived work; Disable/Quit wins against a late reconnect. Unused harness SDKs don't load before first paint. | S9a, S9b |
| PERF-04 | Script native streams across all seven adapters, including append, replace, final corrections, late events, approvals, and runtime replacement. The main process has one mutable transcript item owner; no append is applied twice. Cursor does not forward its accumulated prefix per chunk, and unchanged settled payloads don't stay resident when they can be recovered from disk. Outstanding approval/checkpoint IDs and permitted late updates remain resolvable. | S4a, S4b |
| PERF-05 | With a fixed-size open tail and histories of 200 and 20,000 items, stream 100 frames. No grouping, find-index or usage pass revisits unchanged closed rows; row identity remains stable. Older updates invalidate the affected groups, not the entire history by default. Prepend, rewind, deep-search jump, scroll anchoring, pinned prompt, approval expansion and find hit order retain parity in Standard, Zen and the paged transcript surface. | S5 |
| PERF-06 | Two worktrees and several consumers request the same Git reads concurrently. At most one in-flight read per canonical checkout and query parameters; PR reads share by repository, query and GitHub account, with one successful refresh per freshness interval for equivalent requests. Terminal output in checkout B causes no diff read for A. External edits and explicit refresh still appear within current freshness bounds; retain the Git tab's checkout-keyed presentation cache and folder authorization. | S6 |
| PERF-07 | Multiple synthetic starts repeat the same executable/configuration discovery, then change settings, PATH, working directory, or account. Cache hits reuse safe results; relevant changes and explicit refresh cannot return stale results or clear unrelated Git/tool lookups. A Codex exec start needing MCP/model/skills queries launches at most one helper per identical effective launch context, never reusing a child across starts. Retain separate contexts when environment or request authority differs. Skills discovery stays nonblocking, MCP suppression doesn't fail open, and only demonstrably equivalent catalog data can be reused. | S8 |
| PERF-08 | With fake time and no possible owners, claims, recovery records or panel subscriber, periodic OS samples and summary pushes drop to zero after settling. Reopening or reloading gets a current snapshot; active sessions, terminals, app-owned services and claims reacquire sampling, preserving process attribution, orphan confirmation, terminal Job assignment, explicit refresh/end and error reporting. Unchanged badge summaries aren't republished; an open panel still receives current list/metrics without a separate polling loop. | S7 |
| PERF-09 | Exercise delayed session metadata/index, search, analytics, and mirror/sync work with fake time and injected failed/in-flight writes. Per-key coalescing (trailing for session metadata; retain the existing policy elsewhere) and one follow-up during a write preserve the newest state; cancel/delete cannot resurrect old data. Quit drains durable work in dependency order under the existing cap; mirror/network work keeps its current stop/retry policy and never becomes a mandatory quit upload. Don't route atomic transcript/barrier writes through a generic debounce. | S10 |
| PERF-10 | Exercise startup → stream and settle → browse and page → quit/reopen on sanitized disposable fixtures, with old/new client and checkout variants. Compare baseline and candidate output fingerprints and the named work counts above. Run affected guarded Electron suites and record independent proof; merging the slices does not count as acceptance. | S11 builder owns the check; Lead reruns it on the integrated base |

## Test seams

- **Host and transcript:** assert at the real manager/store/handler boundary with scripted adapters, a temporary data directory, counted writes/SQL mutations, position-based file reads, and sequenced event replay. Check persistent output and resulting renderer state, not just mocked function calls. Cover malformed tails, lost/misordered events, interrupted writes, retries, and current vs superseded runtime generations. Run the Feature map's mandatory session-completion ownership check.
- **Transports and renderer:** use host bridge and web transport fixtures for mixed versions, gap recovery, and projection; real Electron for transcript viewport, sidebar/panes, live remote surface, restored terminal and window startup. Guard Electron runs and use seeded or scripted harnesses wherever the coverage map permits. A component test can't prove first paint, scroll positioning or glyph layout.
- **Git, processes, preflight, shutdown:** use fake clocks, counted fake executables and deferred/faulting I/O for exact spawn, invalidation, load and quit ordering. Keep platform real-reader checks, packaged startup proof, and applicable live harness checks from the Feature map; fixtures do not establish vendor protocol or installed-package behavior.
- **Integrated performance:** S0 pins synthetic data, workload scripts and counters on the baseline before optimization. S11 provides `npx vitest run tests/performance-integrated.test.ts` for the combined offline workflow, plus the guarded suites selected by the trusted check planner. Use the same machine, build mode, inputs, seed and output checks for both revisions; alternate at least five valid baseline/candidate pairs, record ranges, medians, failures, and the limiting work. Save logs and portable records outside Git. No benchmark claim from a skipped check, a warm-cache mismatch or an early error.

## Prior art

The September 2026 performance audit (PR 223, commit `78e5650b`) already established transcript virtualization, bounded Markdown caching, Git read coalescing and batched metadata writes. Constraints carried over from it:

- Measure cold-start CPU/I/O on representative profiles before moving startup boundaries; lazy hydration must preserve shells and first-use behavior.
- Evicting completed histories or adapter item maps requires explicit late-event, approval and resume semantics; dropping references opportunistically is unsafe.
- Local/remote WebSocket push backpressure and full reconnect resynchronization need a coordinated protocol change; disconnecting slow clients or dropping transcript events alone is not safe.

Extend the startup-performance, stream-checkpoint, controlled-turn, session-stop, renderer-streaming, transcript-window, remote-live-recovery, Git-read-performance, process-tracker and shutdown tests. Use the [Feature map](../../.vocs/playbooks/feature-map.md) and [testing coverage map](../TESTING.md#which-suite-a-change-must-keep-passing) for final commands and applicability.

## Slices

Each row owns its production files and slice-specific new tests; shared coverage files may be edited only by the first assigned writer or after that writer lands. L2/L3 include the applicable repo checks, not a substitute for the trusted check plan.

| ID | Slice | Depends on | Owns | Proof |
| --- | --- | --- | --- | --- |
| S0 | Pin work-count fixtures and baseline protocol | — | Spec, `tests/support/performance-*` | Baseline command and input/output fingerprints, L0 L1 |
| S1 | Change-driven session index through desktop | S0 | `src/main/{index,session-manager,store,search,keep-awake}.ts`, `src/main/util/usage-reporter.ts`, desktop `src/shared/ipc.ts` and renderer host/session slices; hook consumers as needed | PERF-01 · L0 L1 L2 L3 |
| S1R | Current and legacy web delivery | S1 | Main entry/bridge wiring, `src/main/{remote,web-server.ts,web-client.ts}`, `src/shared/{ipc,remote-channels,remote-types,transport}.ts`, `relay/src/web-client.ts` (paired transport only), renderer host boundary | PERF-01R · L0 L1 L2 |
| S2 | Persist each settled revision once | S1 | `src/main/{session-manager,session-stream,store}.ts` | PERF-02A · L0 L1 L3 |
| S3 | Indexed pages and shared scanner revision | S2 | `src/main/{store,session-manager,search,analytics,session-git-state}.ts`, `src/main/handlers/sessions.ts`, `src/shared/transcript-page.ts`, new transcript log/index | PERF-02B · L0 L1 L2 L3 |
| S4a | Live-item ownership seam and Cursor | S3 | `src/main/{session-manager,session-stream,session-types}.ts` as applicable, internal harness event seam, Cursor adapter | Cursor PERF-04 · L0 L1 L2 L3 |
| S4b | Migrate remaining stream adapters, retire duplicate owners | S4a | Main session ingress/stream and `src/main/harness/` adapters | All-adapter PERF-04 · L0 L1 L2 L3 |
| S5 | Incremental transcript presentation | S3, S1R | Renderer session slice, transcript components and view model, `TranscriptFind`, `SessionUsage`, `RightPanel` | PERF-05 · L0 L1 L2 |
| S6 | Checkout-scoped local and PR reads | S3, S5 | `src/main/{git,git.ts,session-git-state.ts,pull-requests.ts,handlers/git-fs.ts}`, renderer Git readers/panels, terminal invalidation and session hooks; shared IPC if needed | PERF-06 · L0 L1 L2 |
| S7 | Process observation on demand | S1R, S6 | `src/main/{process-tracker,index}.ts`, `src/main/handlers/app.ts`, process IPC/types, renderer host store and Processes tab | PERF-08 · L0 L1 L2 |
| S9a | Open the window before saved remote reconnect | S7 | `src/main/index.ts`, remote host lifecycle wiring | Reconnect PERF-03 · L0 L1 L2; human review if secrets handling changes |
| S9b | First-paint readiness, terminal hydration and lazy SDKs | S9a, S4b | `src/main/{index,handlers,shutdown,terminal}.ts`, renderer bootstrap, readiness wiring and harness registry | All startup PERF-03 · L0 L1 L2 L3 and packaged launch |
| S8 | Isolated harness preflight and discovery | S9b | `src/main/{runtime,harness-setup,model-catalog-cache}.ts`, harness handlers/registry and resolver/catalog/preflight modules, renderer harness availability | PERF-07 · L0 L1 L2 L3; human hold |
| S10 | Common delayed-write lifecycle, retain domain ordering | S9b | `src/main/{session-manager,store,search,analytics,shutdown}.ts`, `src/main/util/` scheduler, remote mirror/sync timers | PERF-09 · L0 L1 L3 |
| S11 | Integrated acceptance and performance record | S8, S10 | `tests/performance-integrated.test.ts`, performance audit and verification coverage docs | PERF-10 · L0 L1 L2 L3 and A/B evidence |

Ready first: S0, then S1; after S1, transport delivery and transcript durability can proceed in parallel. After the page/transport foundations, live-item migration and renderer derivation can proceed in parallel. Checkout/process work feeds boot, and startup and adapter work share the handoff into readiness. Harness preflight and delayed writes can run in parallel after readiness; the preflight merge hold does not block delayed-write work.

- [x] S0 Pin baseline
- [ ] S1 Desktop session index
- [ ] S1R Web delivery
- [ ] S2 Settled revision persistence
- [ ] S3 Indexed pages and scanner stamps
- [ ] S4a Live-item seam and Cursor
- [ ] S4b Remaining harness adapters
- [ ] S5 Incremental transcript presentation
- [ ] S6 Checkout state
- [ ] S7 Process observation
- [ ] S9a Deferred remote reconnect
- [ ] S9b First-paint readiness
- [ ] S8 Harness preflight
- [ ] S10 Delayed writes
- [ ] S11 Integrated acceptance

## Out of scope

- Relay service or deployment, public web dashboard, CSS size, new features and UI redesign. The paired client transport library is in scope for compatibility; don't revive the retired hosted transcript UI.
- Removing legacy on-disk formats or client support; changing how credentials, approvals, pairing or access policy work.
- Replacing all caches, pollers or timers indiscriminately. Leave unrelated sources and timing policy alone.

## Open

None. The harness-preflight merge hold remains.
