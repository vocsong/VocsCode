import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { AnalyticsStore } from '../src/main/analytics';
import { reconcileForkInheritance } from '../src/main/analytics-migrations';
import { SearchIndex } from '../src/main/search';
import { SessionManager } from '../src/main/session-manager';
import { defaultSettings } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import { deferred } from '../src/main/util/async';
import type { SessionIndexChange } from '../src/shared/ipc';
import { DesktopSessionIndex } from '../src/renderer/src/store/session-index';
import type { SessionMeta } from '../src/shared/types';
import { sessionFixture } from './support/performance-fixture';

async function fixture(push: (change: SessionIndexChange) => void) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-index-repair-'));
  const store = new SessionStore(dir);
  const [a, b] = sessionFixture(50);
  a.title = 'Original';
  b.title = 'Control';
  await store.load();
  await store.upsert(a);
  await store.upsert(b);
  const log = () => undefined;
  const analytics = new AnalyticsStore(dir, { log });
  await analytics.load(store.list());
  const manager = new SessionManager({
    store, settings: { get: () => defaultSettings() } as never, runtime: undefined as never, analytics,
    getSecret: async () => undefined, log, notify() {}, pushEvent() {}, pushSessionIndex: push,
  });
  return { dir, store, a, b, analytics, manager, log, close: async () => {
    await manager.flushPendingPersists();
    await analytics.flush();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } };
}

it('publishes only the corrected fork row after the sweep persists', async () => {
  const changes: SessionIndexChange[] = [];
  const { dir, store, a, b, analytics, manager, log, close } = await fixture((change) => changes.push(change));
  const enteredPersist = deferred<void>();
  const releasePersist = deferred<void>();
  let repair: Promise<unknown> | undefined;
  try {
    a.usage = { ...a.usage, inputTokens: 40, turns: 1, costUsd: 2 };
    b.usage = { ...b.usage, inputTokens: 0, turns: 0, costUsd: 0 };
    await store.persist();
    for (const row of [a, b]) {
      await store.appendTranscript(row.id, { id: 'copied', kind: 'turn', ts: row.createdAt - 1, status: 'completed', durationMs: 1, usage: { inputTokens: 40 }, costUsd: 2 });
    }
    const persist = store.persist.bind(store);
    vi.spyOn(store, 'persist').mockImplementation(async () => {
      enteredPersist.resolve();
      await releasePersist.promise;
      await persist();
    });
    const revision = manager.sessionIndexSnapshot().revision;
    // Replay on the old head through its original startup entry point.
    repair = manager.reconcileForkInheritance?.() ?? reconcileForkInheritance(analytics, store, log);
    await enteredPersist.promise;
    expect(changes).toEqual([]);
    releasePersist.resolve();
    await repair;
    expect(changes.map((change) => [change.revision, change.rows.map(({ session }) => [session.id, session.usage.inputTokens]), change.removed]),
      'fork repair publishes only the corrected row').toEqual([[revision + 1, [[a.id, 0]], []]]);
    const saved = JSON.parse(await fs.readFile(path.join(dir, 'sessions.json'), 'utf8')) as typeof a[];
    expect(saved.find((row) => row.id === a.id)?.usage.inputTokens).toBe(0);
    expect((await store.readTranscript(b.id))[0]).toMatchObject({ costUsd: 0 });
  } finally {
    releasePersist.resolve();
    await repair;
    vi.restoreAllMocks();
    await close();
  }
});

it.each(['persist', 'repriceTurns', 'deleted during repricing'] as const)('keeps desktop spend aligned to live rows after fork repair %s fails', async (failure) => {
  let rows: SessionMeta[] = [];
  const changes: SessionIndexChange[] = [];
  const desktop = new DesktopSessionIndex(() => rows, (next) => { rows = next; });
  const { dir, store, a, b, analytics, manager, close } = await fixture((change) => {
    changes.push(change);
    desktop.change(change);
  });
  try {
    a.usage = { ...a.usage, inputTokens: 40, turns: 1, costUsd: 2 };
    await store.persist();
    await store.appendTranscript(a.id, { id: 'copied', kind: 'turn', ts: a.createdAt - 1, status: 'completed', durationMs: 1, usage: { inputTokens: 40 }, costUsd: 2 });
    const fault = new Error('synthetic fork repair write failure');
    if (failure === 'persist') vi.spyOn(store, 'persist').mockRejectedValueOnce(fault);
    else if (failure === 'repriceTurns') vi.spyOn(store, 'repriceTurns').mockRejectedValueOnce(fault);
    else vi.spyOn(store, 'repriceTurns').mockImplementationOnce(async () => {
      await manager.delete(a.id);
      throw fault;
    });
    const settle = vi.spyOn(analytics, 'settleForkSweep');
    const read = vi.spyOn(store, 'readTranscript');
    const snapshot = manager.sessionIndexSnapshot();
    desktop.snapshot(snapshot);
    const row = () => rows.find(({ id }) => id === a.id);
    expect(row()?.usage.costUsd).toBe(2);
    await expect(manager.reconcileForkInheritance()).rejects.toBe(fault);
    expect(settle).not.toHaveBeenCalled();
    expect(analytics.forkSweepPending).toBe(true);
    const atFault = row();
    if (failure !== 'deleted during repricing') {
      expect(store.get(a.id)?.usage).toMatchObject({ inputTokens: 0, costUsd: 0 });
      const saved = JSON.parse(await fs.readFile(path.join(dir, 'sessions.json'), 'utf8')) as SessionMeta[];
      expect(saved.find(({ id }) => id === a.id)?.usage.costUsd).toBe(2);
    }
    if (failure === 'persist') expect((await store.readTranscript(a.id))[0]).toMatchObject({ costUsd: 0 });
    const readsAtFault = read.mock.calls.length;
    await manager.patch(b.id, { title: 'Unrelated save' });
    expect(atFault?.usage.costUsd, 'desktop agrees with live fork spend despite write failure').toBe(failure === 'deleted during repricing' ? undefined : 0);
    expect(row()).toBe(atFault);
    expect(desktop.needsSnapshot).toBe(false);
    expect(read).toHaveBeenCalledTimes(readsAtFault);
    expect(changes.map(({ revision, rows: changed, removed }) => [revision, changed.map(({ session }) => session.id), removed])).toEqual([
      [snapshot.revision + 1, failure === 'deleted during repricing' ? [] : [a.id], failure === 'deleted during repricing' ? [a.id] : []],
      [snapshot.revision + 2, [b.id], []],
    ]);
  } finally {
    vi.restoreAllMocks();
    await close();
  }
});

it.each(['retry', 'newer edit', 'delete overtakes rename', 'delete hook'] as const)('delivers session revisions through a search write fault (%s)', async (scenario) => {
  const changes: SessionIndexChange[] = [];
  const { dir, store, a, b, manager, close } = await fixture((change) => {
    // Same search-before-desktop order and entry points as the main-process fan-out.
    for (const id of change.removed) search.dropMeta(id);
    for (const { session } of change.rows) search.updateMeta(session);
    changes.push(change);
  });
  const search = new SearchIndex(dir, { store, log: () => undefined });
  let db: DatabaseSync | undefined;
  try {
    await search.init();
    store.hooks.onRemove = (id) => search.dropSession(id);
    db = new DatabaseSync(path.join(dir, 'search.db'));
    const title = () => (db!.prepare('SELECT title FROM session_meta WHERE sessionId = ?').get(a.id) as { title: string } | undefined)?.title;
    const found = (q: string) => search.search({ q, filters: { category: 'title' } }).results.map((result) => result.sessionId);
    db.exec(`CREATE TABLE writes (sessionId TEXT, title TEXT);
      CREATE TRIGGER count_update AFTER UPDATE ON session_meta BEGIN INSERT INTO writes VALUES (new.sessionId, new.title); END;
      CREATE TRIGGER count_delete AFTER DELETE ON session_meta BEGIN INSERT INTO writes VALUES (old.sessionId, NULL); END;
      CREATE TRIGGER fail_rename BEFORE UPDATE ON session_meta WHEN new.title = 'Amethyst' BEGIN SELECT RAISE(ABORT, 'synthetic metadata fault'); END;`);
    const revision = manager.sessionIndexSnapshot().revision;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    if (scenario !== 'delete hook') {
      const rename = await manager.patch(a.id, { title: 'Amethyst' }).catch((error: unknown) => error);
      expect(changes.map((change) => [change.revision, change.rows.map(({ session }) => session.title)]), 'desktop receives rename despite search write fault').toEqual([[revision + 1, ['Amethyst']]]);
      expect(rename).toMatchObject({ title: 'Amethyst' });
      expect(title()).toBe('Original');
    }
    db.exec('DROP TRIGGER fail_rename');
    if (scenario === 'newer edit') await manager.patch(a.id, { title: 'Emerald' });
    if (scenario.startsWith('delete')) {
      if (scenario === 'delete hook') db.exec(`CREATE TRIGGER fail_delete BEFORE DELETE ON session_meta WHEN old.title = 'Original' BEGIN SELECT RAISE(ABORT, 'synthetic removal fault'); END;`);
      const removal = manager.delete(a.id);
      const [result] = await Promise.allSettled([removal]);
      expect(changes.at(-1)?.removed, 'desktop receives deletion despite search write fault').toEqual([a.id]);
      expect(result.status).toBe('fulfilled');
      expect(store.get(a.id)).toBeUndefined();
      expect(title()).toBe('Original');
      if (scenario === 'delete hook') db.exec('DROP TRIGGER fail_delete');
    }
    const expected = scenario === 'retry' ? 'Amethyst' : scenario === 'newer edit' ? 'Emerald' : undefined;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(title()).toBe(expected);
    expect(found('Control')).toEqual([b.id]);
    expect(found('Original')).toEqual([]);
    expect(found('Amethyst')).toEqual(scenario === 'retry' ? [a.id] : []);
    if (expected) expect(found(expected)).toEqual([a.id]);
    expect(db.prepare('SELECT sessionId, title FROM writes').all()).toEqual([{ sessionId: a.id, title: expected ?? null }]);
  } finally {
    vi.useRealTimers();
    db?.close();
    search.close();
    await close();
  }
});
