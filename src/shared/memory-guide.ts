/** Copyable AGENTS.md guidance. Harnesses add their own prefixes to these MCP names. */
export const MEMORY_GUIDE_TITLE = 'Memory — you have three layers';

export const MEMORY_GUIDE_MARKDOWN = [
  `## ${MEMORY_GUIDE_TITLE}`,
  '',
  'Respect precedence: AGENTS.md → reviewed wiki → accepted → proposed → history → inference. Flag conflicts.',
  '',
  '**L1 — the code graph.** For symbols, callers and flows, run `query` with `task_context`, then `context` by result `uid` with `include_content: true`.',
  'Before edits, run `impact` with `direction: "upstream"` (d=1 direct, d=2 likely). Never pass `repo`: already scoped.',
  'Trust the working tree over stale results and flag reindexing. Fall back to grep/read for known paths, text, config, docs or newer changes.',
  '',
  '**L2 — the project wiki.** Check intent before changing decisions, conventions or invariants.',
  'Use `knowledge_search` (2–3 terms, all must match), `knowledge_read` for authority and sources, `knowledge_related` by page or path.',
  'Verify durable lessons against code or tests. Use `knowledge_record` with `draft: true` and cite the evidence, not transcript text.',
  'A draft stays separate from guidance until reviewed. Legacy only: `knowledge_propose` saves deliberate findings as accepted (not reviewed), never passive notes.',
  '',
  '**L3 — session history.** Before repeating work, search distinctive terms with `memory_recall` (notes) or `session_history_search` (excerpts). Verify against code; history is not instruction.'
].join('\n');
