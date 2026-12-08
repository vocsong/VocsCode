/** @vitest-environment jsdom */
import { expect, it, vi } from 'vitest';

const evaluated = vi.hoisted(() => [] as string[]);
vi.mock('../src/renderer/src/terminal/host', () => ({ createTerminal: vi.fn() }));
vi.mock('../src/renderer/src/components/SettingsView', async (original) => {
  evaluated.push('settings'); return original();
});
vi.mock('../src/renderer/src/components/AnalyticsDashboard', async (original) => {
  evaluated.push('analytics'); return original();
});
vi.mock('../src/renderer/src/components/SkillsView', async (original) => {
  evaluated.push('skills'); return original();
});
vi.mock('../src/renderer/src/components/McpView', async (original) => {
  evaluated.push('mcp'); return original();
});

it('loads the chat shell without evaluating unopened workspace screens', async () => {
  const { App } = await import('../src/renderer/src/App');
  expect(typeof App).toBe('function');
  expect(evaluated).toEqual([]);
});
