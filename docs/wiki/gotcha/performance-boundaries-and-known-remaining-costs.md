---
id: gotcha/performance-boundaries-and-known-remaining-costs
title: Performance boundaries and known remaining costs
kind: gotcha
status: current
scope: repo
confidence: medium
claim: The performance audit fixed specific work-count regressions with named regression boundaries and left a documented list of costs that still need separate measurement or lifecycle design.
keywords: [performance, virtual scrolling, work counts, regression boundary, audit, eviction, startup, grep]
sources:
  - type: file
    ref: docs/PERFORMANCE-AUDIT.md
    note: "coverage, fixed items with boundaries, and remaining work requiring separate measurement"
anchors:
  - file: docs/PERFORMANCE-AUDIT.md
related:
  - Sessions are the unit of work
  - Verification bar and change discipline
created_at: 2026-09-14T11:39:57.884Z
updated_at: 2026-09-14T12:32:41.529Z
updated_by: job:bootstrap
review_state: reviewed
reviewed_by: human
reviewed_at: 2026-09-14T12:32:41.528Z
---
This audit is explicitly a source-level review of work counts and Windows Electron integration checks — not a CPU/heap profile and not a claim that every workload is optimal. It covers startup and runtime discovery, Git and background work, session management and persistence, all seven adapters' streaming paths, native tools, provider/model clients, renderer store subscriptions, transcript and Markdown rendering, terminal lifecycle, and local/remote transports; relay deployment and other operating systems were not load-tested.

Representative fixes, each with the regression boundary it was verified against: virtual scrolling now binary-searches row offsets instead of scanning all preceding rows (fewer than 50 offset reads in a deep viewport, versus 90,012 before); transcript rows memoize against constituent item identities rather than freshly allocated grouping wrappers, so an unchanged command group does not rerender when only the answer changes; completed Markdown replies use a bounded LRU instead of caching intermediate prefixes; the Git panel shares summary reads with debounce and a single pending refresh; branch overview probes at most four branches concurrently; session metadata coalesces bursts into one durable index write; native grep parses incrementally under a global result cap and input budget. Each was checked against exact counts, ordering or terminal state rather than impressions.

Equally important is what remains open, and these are stated as unmeasured rather than fixed: startup still eagerly imports terminal and UI code, resolves the first PATH hit synchronously and restores terminal snapshots before creating the window; full history grouping and find-mode/deep-search highlighting still temporarily process or mount the complete transcript (virtualization loss was fixed, indexed search was not); completed histories and adapter item maps stay resident because eviction needs explicit late-event, approval and resume semantics; Cursor's accumulated snapshots and some checkpoints can write redundant full snapshots; and folder polling, filename searches and terminal-driven Git invalidation can still duplicate work across consumers. Treat those as design constraints, not as known-good behavior.

