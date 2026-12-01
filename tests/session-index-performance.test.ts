import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { createAdapter } from '../src/main/harness/registry';
import type { HarnessContext } from '../src/main/harness/types';
import { SessionManager } from '../src/main/session-manager';
import { SessionStore } from '../src/main/store';
import { SearchIndex } from '../src/main/search';
import { defaultSettings } from '../src/main/settings';
import type { SessionMeta, SessionEventEnvelope } from '../src/shared/types';
import type { SessionIndexChange } from '../src/shared/ipc';
import { SESSION_SIZES, sessionFixture } from './support/performance-fixture';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

it.each(SESSION_SIZES)('bounds usage publication at adapter ingress (%i sessions)', async (size) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-s1-'));
  const store = new SessionStore(dir);
  const search = new SearchIndex(dir, { store, log: () => undefined });
  let db: DatabaseSync | undefined;
  let manager: SessionManager | undefined;
  const runtimes: HarnessContext[] = [];
  vi.mocked(createAdapter).mockImplementation((_id, ctx) => {
    runtimes.push(ctx);
    return { id: 'native', busy: false, start: async () => {}, dispose: async () => {}, send: async () => {}, interrupt: async () => {}, setEffort: async () => {}, setModel: async () => {}, setPermissionMode: async () => {} };
  });
  try {
    const fixture = sessionFixture(size);
    const target = fixture[size / 2];
    target.config = { ...target.config, harness: 'native', projectRoot: dir, model: { provider: 'local', model: 'synthetic' } };
    target.cwd = dir;
    const input = { text: 'synthetic input' };
    await fs.writeFile(path.join(dir, 'sessions.json'), JSON.stringify(fixture));
    await store.load();
    await search.init();
    store.hooks.onRemove = (id) => search.dropSession(id);
    db = new DatabaseSync(path.join(dir, 'search.db'));
    db.exec(`CREATE TABLE counts (op TEXT);
      CREATE TRIGGER attempt BEFORE INSERT ON session_meta BEGIN INSERT INTO counts VALUES ('attempt'); END;
      CREATE TRIGGER updated AFTER UPDATE ON session_meta BEGIN INSERT INTO counts VALUES ('updated'); END;
      CREATE TRIGGER deleted AFTER DELETE ON session_meta BEGIN INSERT INTO counts VALUES ('deleted'); END;`);
    const pushed: SessionEventEnvelope[] = [];
    let visits = 0;
    let publications = 0;
    const incremental = typeof SessionManager.prototype.sessionIndexSnapshot === 'function';
    const pushSessions = (list: SessionMeta[]) => {
      publications++;
      for (const _ of list) visits++;
      search.syncMeta(list);
    };
    const pushSessionIndex = (change: SessionIndexChange) => {
      publications++;
      for (const { session } of change.rows) {
        visits++;
        search.updateMeta(session);
      }
      for (const id of change.removed) {
        visits++;
        search.dropMeta(id);
      }
    };
    manager = new SessionManager({
      store, settings: { get: () => defaultSettings() } as never, runtime: undefined as never,
      analytics: { touchSession() {}, recordUserMessage() {}, recordUsage() {}, recordUserInputs() {}, async flush() {} } as never,
      getSecret: async () => undefined, log() {}, notify() {}, pushEvent: (env) => pushed.push(env),
      ...(incremental ? { pushSessionIndex } : { pushSessions }),
    });
    await manager.send(target.id, input);
    const ctx = runtimes[0];
    pushed.length = 0;
    visits = publications = 0;
    db.exec('DELETE FROM counts');
    for (let outputTokens = 1; outputTokens <= 20; outputTokens++) ctx.emit({ type: 'usage', totals: { ...target.usage, outputTokens } });
    ctx.emit({ type: 'status', status: 'idle' });
    const usage = pushed.flatMap(({ event }) => event.type === 'usage' ? [event.totals.outputTokens] : []);
    expect(usage.at(-1)).toBe(20);
    expect(pushed.at(-1)?.event).toEqual({ type: 'status', status: 'idle' });
    const count = () => ({ visits, publications, sql: db!.prepare('SELECT op, COUNT(*) AS n FROM counts GROUP BY op ORDER BY op').all() });
    const clear = () => { visits = publications = 0; db!.exec('DELETE FROM counts'); };
    const steps = [{ step: 'usage+status', ...count() }];
    clear();
    await manager.patch(target.id, { title: 'synthetic revised title' });
    expect(search.search({ q: 'revised', filters: { category: 'title' } }).results[0]?.sessionId).toBe(target.id);
    steps.push({ step: 'title', ...count() });
    await manager.stop(target.id);
    await manager.send(target.id, input);
    ctx.emit({ type: 'usage', totals: { ...target.usage, outputTokens: 999 } });
    expect(manager.get(target.id)?.usage.outputTokens).toBe(20);
    await manager.stop(target.id);
    clear();
    const second = fixture[size / 2 + 1].id;
    expect(await manager.deleteMany([target.id, second, target.id])).toBe(2);
    expect(store.get(target.id)).toBeUndefined();
    expect(search.search({ q: 'revised', filters: { category: 'title' } }).results).toEqual([]);
    steps.push({ step: 'deleteMany', ...count() });
    console.info('S1 observed', JSON.stringify({ size, usage, steps }));
    if (process.env.VOCS_PERFORMANCE_EXPECT_BASELINE === '1') {
      expect(usage).toHaveLength(20);
      expect(steps.map(({ visits }) => visits)).toEqual([size * 21, size, size - 2]);
      return;
    }
    expect(usage.length, 'usage burst delivery count').toBeLessThanOrEqual(2);
    expect(steps).toEqual([
      { step: 'usage+status', visits: 3, publications: 3, sql: [] },
      { step: 'title', visits: 1, publications: 1, sql: [{ op: 'attempt', n: 1 }, { op: 'updated', n: 1 }] },
      { step: 'deleteMany', visits: 2, publications: 1, sql: [{ op: 'deleted', n: 2 }] }
    ]);
  } finally {
    await manager?.stopAll();
    await manager?.flushPendingPersists();
    db?.close();
    search.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
