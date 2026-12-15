---
id: concept/four-memory-layers-and-layer-2-is-the-project-wiki
title: "Four memory layers, and Layer 2 is the project wiki"
kind: concept
status: current
scope: repo
confidence: medium
claim: "Vocs Code separates four kinds of memory, and Layer 2 — markdown pages under .vocs-code/wiki — is the only one that answers what the project means rather than what the code currently does."
keywords: [Layer 2, project knowledge, wiki, GitNexus, episodes, digest, vocs-memory, labels, relation graph, automated ingestion, utility model]
sources:
  - type: file
    ref: docs/MEMORY.md
    note: "layer table, the one-line distinction, five seams, storage layout"
anchors:
  - file: src/main/knowledge/store.ts
  - file: src/main/knowledge/service.ts
  - file: src/main/knowledge/synth.ts
  - file: src/shared/knowledge.ts
  - file: resources/mcp/vocs-memory.mjs
  - file: src/renderer/src/components/KnowledgeTab.tsx
related:
  - One normalized event stream across every harness
created_at: 2026-09-14T11:39:57.800Z
updated_at: 2026-09-15T04:32:00.000Z
updated_by: human
review_state: reviewed
reviewed_by: human
reviewed_at: 2026-09-14T11:59:44.807Z
---
The layers, and the question each one answers:

- **L1 structural** — what does the code currently do? Owned by GitNexus, rebuilt by indexing.
- **L2 project knowledge** — what does this project mean, why is it designed this way, what must stay true? Markdown pages ingested automatically and corrected by hand, versioned in git.
- **L3 episodic** — what happened while agents worked here? Session transcripts and episodes; append-only, private, disposable.
- **L4 organisational** — what does the wider organisation know? Not built.

The one-line rule that keeps them apart: GitNexus answers "what exists"; Layer 2 answers "what does it mean", and never the other way around. Anything indexing can regenerate is not L2 content, and anything that only makes sense as "in session X we found…" is L3.

Five seams connect L2 to the rest of the app. **Pull**: a `vocs-memory` stdio MCP server (search, read, related, propose, status) is an app-shipped built-in, materialized per session and injected into harnesses whose MCP capability is inject or client; a project with no wiki gets no server at all. **Push**: when a wiki exists and priming is on, a new session's system prompt gains a bounded digest naming the most useful pages — never page bodies, never outranking AGENTS.md. **App surface**: the Knowledge panel and app-side agents read the same service, so they cannot disagree about what the wiki says. **Jobs**: one background completion at a time on the utility model; ingestion is automatic — pages land as `current` with `updated_by: agent:*`, ranked below anything human-reviewed and below AGENTS.md, and a rejected claim is tombstoned so it is not refiled. **Graph**: a rebuildable derived relation graph (authored edges plus shared anchors, labels and wikilinks) expands retrieval beyond the lexical match.

Storage is local-first under the project, git-excluded by the existing `.vocs-code/` convention: `<kind>/<slug>.md` pages (path is the id), branch-scope pages overlaid for a session on that branch, `_scan.json` for the incremental docs scan, `_graph.json` for the derived graph, and `_proposals/` as a legacy queue that is still read but no longer written.

