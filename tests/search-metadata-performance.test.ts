import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { SearchIndex } from '../src/main/search';
import { SessionStore } from '../src/main/store';
import { sessionFixture } from './support/performance-fixture';

it('only submits changed searchable rows to SQLite across status, title, deletion and reopen', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-search-perf-'));
  const sessions = sessionFixture(500);
  await fs.writeFile(path.join(root, 'sessions.json'), JSON.stringify(sessions));
  const store = new SessionStore(root);
  await store.load();
  const search = new SearchIndex(root, { store, log: () => undefined });
  const backfill = vi.spyOn(search as unknown as { backfill(): Promise<void> }, 'backfill');
  let db: DatabaseSync | undefined;
  try {
    await search.init();
    await backfill.mock.results[0]?.value;
    expect(search.available).toBe(true);
    db = new DatabaseSync(path.join(root, 'search.db'));
    db.exec(`CREATE TABLE perf_attempts (sessionId TEXT);
      CREATE TRIGGER perf_attempt BEFORE INSERT ON session_meta BEGIN INSERT INTO perf_attempts VALUES (new.sessionId); END;`);
    // New objects and in-place changes are both normal manager publication patterns.
    await search.syncMeta(sessions.map((s) => ({ ...s, status: 'stopped' })));
    const unchanged = db.prepare('SELECT COUNT(*) AS n FROM perf_attempts').get()?.n;
    db.exec('DELETE FROM perf_attempts');
    sessions[10]!.title = 'searchperfuniquetitle';
    store.get(sessions[10]!.id)!.title = sessions[10]!.title;
    await search.syncMeta(sessions);
    expect((await search.search({ q: 'searchperfuniquetitle' })).results.map((r) => r.sessionId)).toContain(sessions[10]!.id);
    expect(db.prepare('SELECT sessionId FROM perf_attempts').all()).toEqual([{ sessionId: sessions[10]!.id }]);
    db.exec('DELETE FROM perf_attempts');
    await search.syncMeta(sessions.slice(1));
    expect(db.prepare('SELECT COUNT(*) AS n FROM session_meta').get()?.n).toBe(499);
    await search.dropSession(sessions[10]!.id);
    await search.syncMeta(sessions.slice(1));
    expect(db.prepare('SELECT sessionId FROM perf_attempts').all()).toEqual([{ sessionId: sessions[10]!.id }]);
    await search.close();
    await search.init();
    await backfill.mock.results[1]?.value;
    expect(search.available).toBe(true);
    expect((await search.search({ q: 'searchperfuniquetitle' })).results.map((r) => r.sessionId)).toContain(sessions[10]!.id);
    expect(unchanged).toBe(0);
  } finally {
    await search.close();
    backfill.mockRestore();
    db?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
