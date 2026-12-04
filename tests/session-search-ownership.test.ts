import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { AnalyticsStore } from '../src/main/analytics';
import { SearchIndex } from '../src/main/search';
import { SessionManager } from '../src/main/session-manager';
import { defaultSettings } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import { deferred } from '../src/main/util/async';
import { sessionFixture } from './support/performance-fixture';

it.each(['metadata retry', 'rewrite resync', 'boot backfill'])('Search %s follows committed ownership', async (mode) => {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'vocs-search-owner-'));
  const store = new SessionStore(dir);
  const [base, control] = sessionFixture(50);
  const entry = { ...base, title: 'Original' };
  const id = entry.id;
  const log = () => undefined;
  let search = new SearchIndex(dir, { store, log });
  const watchBackfill = () => vi.spyOn(search as unknown as { backfill(): Promise<void> }, 'backfill');
  const watchSync = () => vi.spyOn(search as unknown as { syncSessionFromDisk(id: string): Promise<void> }, 'syncSessionFromDisk');
  const analytics = new AnalyticsStore(dir, { log });
  const manager = new SessionManager({
    store, settings: { get: () => defaultSettings() } as never, runtime: undefined as never, analytics,
    getSecret: async () => undefined, log, notify() {}, pushEvent() {},
    pushSessionIndex(change) {
      for (const removed of change.removed) search.dropMeta(removed);
      for (const { session } of change.rows) search.updateMeta(session);
    },
  });
  const entered = deferred<void>();
  const release = deferred<void>();
  const readEntered = deferred<void>();
  const releaseRead = deferred<void>();
  const cleanupEntered = deferred<void>();
  const releaseCleanup = deferred<void>();
  const removed = vi.fn((sid: string) => search.dropSession(sid));
  let deletion: Promise<unknown> | undefined;
  let db: DatabaseSync | undefined;
  try {
    await store.load();
    await store.upsert(control);
    await store.importSession(entry, [{ kind: 'user', id: 'old', ts: 1, text: 'orchid' }], 'handoff');
    await analytics.load(store.list());
    let backfill = watchBackfill();
    let sync = watchSync();
    await search.init();
    await backfill.mock.results[0].value;
    sync.mockClear();
    store.hooks = { onRemove: removed, onRewrite: (sid) => search.resyncSession(sid) };
    const sql = db = new DatabaseSync(path.join(dir, 'search.db'));
    const title = sql.prepare('SELECT title FROM session_meta WHERE sessionId = ?');
    const hit = (q: string) => search.search({ q }).results.map(({ sessionId }) => sessionId);
    expect(hit('Original')).toEqual([id]);
    expect(hit('orchid')).toEqual([id]);
    expect(title.get(control.id)?.title).toBe(control.title);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    if (mode === 'metadata retry') {
      sql.exec(`CREATE TRIGGER fail_rename BEFORE UPDATE ON session_meta WHEN new.title = 'Amethyst' BEGIN SELECT RAISE(ABORT, 'synthetic metadata fault'); END;`);
      await manager.patch(id, { title: 'Amethyst' });
      expect(title.get(id)?.title).toBe('Original');
      sql.exec('DROP TRIGGER fail_rename');
    } else {
      if (mode === 'boot backfill') search.close();
      await store.rewriteTranscript(id, [{ kind: 'user', id: 'new', ts: 2, text: 'amethyst replacement' }]);
    }
    const fault = Object.assign(new Error('held sessions.json rename'), { code: 'ENOSPC' });
    const file = path.join(dir, 'sessions.json');
    if (mode === 'metadata retry') {
      expect(JSON.parse(await fs.readFile(file, 'utf8'))[0].title).toBe('Amethyst');
    }
    const rename = fs.rename.bind(fs);
    let fail = true;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to !== file || !fail) return rename(from, to);
      fail = false;
      entered.resolve();
      await release.promise;
      throw fault;
    });
    deletion = manager.delete(id).catch((error: unknown) => error);
    await entered.promise;
    expect(store.get(id)).toBeUndefined();
    expect(manager.sessionIndexSnapshot().rows[0]?.session.title).toBe(mode === 'metadata retry' ? 'Amethyst' : 'Original');
    if (mode === 'boot backfill') {
      search = new SearchIndex(dir, { store, log });
      backfill = watchBackfill();
      sync = watchSync();
      await search.init();
      expect(backfill).toHaveBeenCalledOnce();
      await backfill.mock.results[0].value;
    } else {
      const delay = mode === 'metadata retry' ? 100 : 400;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(title.get(id)?.title).toBe('Original');
      expect(sync).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all(sync.mock.results.map(({ value }) => value));
    }
    const heldTitle = title.get(id)?.title;
    release.resolve();
    expect(await deletion).toBe(fault);
    expect(removed).not.toHaveBeenCalled();
    const query = mode === 'metadata retry' ? 'Amethyst' : 'amethyst replacement';
    expect(hit(query), 'survivor is searchable without a repair scan').toEqual([id]);
    expect(heldTitle).toBe(mode === 'metadata retry' ? 'Amethyst' : 'Original');
    if (mode === 'metadata retry') {
      expect(hit('Original')).toEqual([]);
      expect(sync).not.toHaveBeenCalled();
    } else {
      expect(hit('orchid')).toEqual([]);
      expect(sync.mock.calls.filter(([sid]) => sid === id)).toEqual([[id]]);
    }
    expect(backfill).toHaveBeenCalledOnce();

    // Leave both a metadata retry and an in-flight transcript resync behind a real deletion.
    sql.exec(`CREATE TRIGGER fail_again BEFORE UPDATE ON session_meta WHEN new.title = 'Jasper' BEGIN SELECT RAISE(ABORT, 'synthetic metadata fault'); END;`);
    await manager.patch(id, { title: 'Jasper' });
    sql.exec('DROP TRIGGER fail_again');
    await store.rewriteTranscript(id, [{ kind: 'user', id: 'last', ts: 3, text: 'late resync' }]);
    const read = store.readTranscript.bind(store);
    vi.spyOn(store, 'readTranscript').mockImplementation(async (sid, history) => {
      const result = await read(sid, history);
      if (sid === id) {
        readEntered.resolve();
        await releaseRead.promise;
      }
      return result;
    });
    search.flushNow();
    await Promise.race([readEntered.promise, sync.mock.results.at(-1)?.value]);
    expect(vi.mocked(store.readTranscript).mock.calls).toEqual([[id]]);
    const rm = fs.rm.bind(fs);
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (target === store.sessionDir(id)) {
        cleanupEntered.resolve();
        await releaseCleanup.promise;
      }
      return rm(target, options);
    });
    const removal = store.remove(id, () => search.dropMeta(id));
    deletion = removal.catch((error: unknown) => error);
    await cleanupEntered.promise;
    expect(store.indexRow(id)).toBeUndefined();
    releaseRead.resolve();
    await Promise.all(sync.mock.results.map(({ value }) => value));
    expect(sql.prepare('SELECT itemId FROM items WHERE sessionId = ? AND itemId = ?').all(id, 'last')).toEqual([]);
    // Give committed cleanup a coverage row to purge even though the rewrite invalidated its stamp.
    sql.prepare('INSERT INTO files (sessionId, mtime, size) VALUES (?, 0, 0)').run(id);
    sql.exec('CREATE TABLE purges (kind TEXT)');
    for (const table of ['session_meta', 'items', 'files']) {
      sql.exec(`CREATE TRIGGER count_${table} AFTER DELETE ON ${table} BEGIN INSERT INTO purges VALUES ('${table}'); END;`);
    }
    releaseCleanup.resolve();
    await removal;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(removed.mock.calls).toEqual([[id]]);
    expect(sql.prepare('SELECT kind FROM purges ORDER BY kind').all().map(({ kind }) => kind)).toEqual(['files', 'items', 'session_meta']);
    for (const table of ['session_meta', 'items', 'files']) {
      expect(sql.prepare(`SELECT sessionId FROM ${table} WHERE sessionId = ?`).all(id)).toEqual([]);
    }
    expect(title.get(control.id)?.title).toBe(control.title);
    expect(hit('late resync')).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    release.resolve();
    releaseRead.resolve();
    releaseCleanup.resolve();
    await deletion;
    vi.useRealTimers();
    vi.restoreAllMocks();
    db?.close();
    search.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 10_000);
