# Project knowledge — Layer 2 memory

Layer 2 is the project wiki under `<projectRoot>/.vocs-code/wiki/`. Layer routing and authority are in [`AGENTS.md`](../AGENTS.md#memory-routing). For the desktop memory ledger, scoped evidence, collections and the built-in Graphify index, see [Local Knowledge and Memory](INTELLIGENCE.md).

Code: `src/main/knowledge/`, `src/shared/knowledge.ts`, `resources/mcp/vocs-memory.mjs`, `src/main/mcp/memory.ts`; the git-boundary hooks are in `src/main/handlers/git-fs.ts`.

## Agent memory recipes

See `src/shared/memory-guide.ts` and the `vocs-memory` MCP server's own instructions.

## What belongs in Layer 2

- **GitNexus answers "what exists"; Layer 2 answers "what does it mean", and never the other way around.** Anything GitNexus can regenerate by indexing is not L2 content: no symbols, call graphs, line numbers, file inventories or "current API" tables.
- **No second copy of L1.** Pages may name a file and a symbol in `anchors:`; those are pointers.
- **Not a transcript dump.** Anything that only makes sense with "in session X we found…" is L3, not L2. A page must stand alone; a session reference is evidence, not content.
- **Not a replacement for AGENTS.md.** Prefer human-reviewed wiki pages to accepted or proposed claims. Surface conflicts instead of silently overriding higher-authority guidance. If a wiki finding challenges a repo rule, propose an edit for a human to decide; don't turn passive notes into rules.
- **Not an unbounded rewriter.** Ingestion writes and updates pages automatically, but it never deletes, never edits AGENTS.md, never refiles a tombstoned claim, and never touches `docs/wiki/` — Publish is an explicit act. Cross-project retrieval belongs to a separate collection grant, not to the wiki store or ingestion jobs.

## Design decisions

- **Markdown is the only source of truth; the graph is derived.** `KnowledgeService.search()` is the seam where a rebuildable FTS index or embeddings can go later, once a measured retrieval failure asks for them. No vector database until then.

## Concurrent writes and recovery

The write lock is implemented in `resources/mcp/knowledge-write.mjs`.

After a crash, stop **all** app and MCP writers for that project, inspect the wiki and remove only its abandoned `_write.lock/` directory before retrying. Leftover `*.tmp` siblings are not pages and may also be removed while every writer is stopped. Do not remove a lock while another session may still be writing. The lock coordinates Vocs writers, not arbitrary external editors; stop them too before repairing damaged page files.
