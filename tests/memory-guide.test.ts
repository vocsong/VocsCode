import { describe, expect, it } from 'vitest';
import { MEMORY_GUIDE_MARKDOWN } from '../src/shared/memory-guide';

describe('copyable memory guide', () => {
  it('names the tool sequence an agent follows for each memory layer', () => {
    expect(MEMORY_GUIDE_MARKDOWN).toMatch(/`query`[\s\S]*?`context`[\s\S]*?`impact`/);
    expect(MEMORY_GUIDE_MARKDOWN).toMatch(/`knowledge_search`[\s\S]*?`knowledge_read(?:`|\()/);
    expect(MEMORY_GUIDE_MARKDOWN).toMatch(/`knowledge_record` with `draft: true`/);
    for (const tool of ['knowledge_related', 'knowledge_propose', 'memory_recall', 'session_history_search']) {
      expect(MEMORY_GUIDE_MARKDOWN, tool).toContain(`\`${tool}\``);
    }
  });
});
