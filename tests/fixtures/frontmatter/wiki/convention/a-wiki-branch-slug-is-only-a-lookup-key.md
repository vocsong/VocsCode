---
id: convention/a-wiki-branch-slug-is-only-a-lookup-key
title: A wiki branch slug is only a lookup key
kind: convention
status: current
scope: repo
claim: "The branch name stored in wiki page metadata, not the lossy directory slug, determines whether the page belongs to a session's branch overlay."
keywords: [branchSlug, wiki, branch overlay, scope]
labels: [project-knowledge, permissions]
sources:
  - type: file
    ref: src/shared/knowledge.ts
    note: branchSlug is a lossy directory key.
  - type: file
    ref: src/main/knowledge/store.ts
    note: Local intelligence implementation checks the exact metadata branch.
  - type: file
    ref: tests/knowledge-store.test.ts
    note: "Regression test with colliding branch names covers read, update, and delete."
anchors:
  - file: src/shared/knowledge.ts
    symbol: branchSlug
  - file: src/main/knowledge/store.ts
    symbol: pageInSlice
evidence_count: 1
created_at: 2026-11-22T13:59:04.695Z
updated_at: 2026-11-22T13:59:04.695Z
updated_by: agent:mcp
---
`branchSlug` intentionally flattens separators and other characters, so names such as `topic/one` and `topic-one` can map to the same folder. Treat the folder as a candidate location only: match exact branch metadata on reads and before overwriting or deleting. Never let a collision silently replace a different branch's page or pull it into a context packet.
