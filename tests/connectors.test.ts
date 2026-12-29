import { expect, it } from 'vitest';
import { connectors, definition, providerPreview, recipeFor, safeDestination } from '../src/shared/connectors';

it('does not expose provider arguments, environment, headers or credential URLs for sharing', () => {
  for (const d of [
    { id: 'a', transport: 'stdio' as const, command: 'node', args: ['canary'], env: { KEY: 'canary' } },
    { id: 'b', transport: 'http' as const, url: 'https://example.org/mcp', headers: { Authorization: 'canary' } },
    { id: 'c', transport: 'http' as const, url: 'https://example.org/mcp?token=canary' }
  ]) {
    const preview = providerPreview(d);
    expect(JSON.stringify(preview)).not.toContain('canary');
    expect(safeDestination(preview)).toBeUndefined();
  }
});

it('ships only unique, fixed HTTPS recipes and does not adopt custom credentials', () => {
  expect(connectors.length).toBeGreaterThan(20);
  for (const field of ['id', 'url'] as const) expect(new Set(connectors.map(c => c[field])).size).toBe(connectors.length);
  for (const c of connectors) {
    const def = definition(c);
    expect(def.url).toMatch(/^https:\/\/[\w.-]+(\/[\w/-]*)?$/);
    expect(recipeFor(def)).toBe(c);
    expect(recipeFor({ ...def, headers: { Authorization: 'custom' } })).toBeUndefined();
    expect(recipeFor({ ...def, url: def.url + '/other' })).toBeUndefined();
    expect(c.source).toMatch(/^https:/);
  }
});
