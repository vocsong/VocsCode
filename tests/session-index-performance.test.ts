import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { SessionStore } from '../src/main/store';
import { sessionFixture } from './support/performance-fixture';

it('freezes the index directly as JSON without deep-cloning every session first', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-index-perf-'));
  const file = path.join(root, 'sessions.json');
  await fs.writeFile(file, JSON.stringify(sessionFixture(500)));
  const store = new SessionStore(root);
  await store.load();
  const clone = vi.spyOn(globalThis, 'structuredClone');
  try {
    const target = store.get('perf-session-10')!;
    target.title = 'revised title';
    await store.upsert(target);
    const calls = clone.mock.calls.length;
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual(store.list());
    expect(calls).toBe(0);
  } finally {
    clone.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});
