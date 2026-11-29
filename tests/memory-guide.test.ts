import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MEMORY_GUIDE_MARKDOWN } from '../src/shared/memory-guide';

const root = path.resolve(__dirname, '..');

describe('repo memory routing', () => {
  it('keeps the three-layer routing at startup and links to the recipes', () => {
    const agents = readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('docs/MEMORY.md#agent-memory-recipes');
    for (const owner of ['L1 — code graph', 'L2 — project wiki', 'L3 — session history']) {
      expect(agents).toContain(owner);
    }
  });

  it('documents the copyable MCP guide’s tool sequence in the repo recipes', () => {
    const docs = readFileSync(path.join(root, 'docs', 'MEMORY.md'), 'utf8').replace(/\r\n/g, '\n');
    const recipes = /^## Agent memory recipes\n([\s\S]*?)(?=^## )/m.exec(docs)?.[1] ?? '';
    for (const guide of [MEMORY_GUIDE_MARKDOWN, recipes]) {
      expect(guide).toMatch(/`query`[\s\S]*?`context`[\s\S]*?`impact`/);
      expect(guide).toMatch(/`knowledge_search`[\s\S]*?`knowledge_read(?:`|\()/);
      expect(guide).toMatch(/`knowledge_record` with `draft: true`/);
      for (const tool of ['knowledge_related', 'knowledge_propose', 'memory_recall', 'session_history_search']) {
        expect(guide, tool).toContain(`\`${tool}\``);
      }
    }
  });
});
