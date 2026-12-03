import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { SearchIndex } from '../../src/main/search';
import { SessionStore } from '../../src/main/store';
import { transcriptPage } from '../../src/shared/transcript-page';
import type { SessionMeta } from '../../src/shared/types';
import {
  HISTORY_SIZES, LONG_SESSION_ID, PAGE_REQUESTS, PERFORMANCE_SEED, SESSION_SIZES,
  historyFixture, jsonlFingerprint, longTranscriptJsonl, performanceFingerprint, sessionFixture, streamingFixture
} from './performance-fixture';

const assertBaselineCounts = process.env.VOCS_PERFORMANCE_EXPECT_BASELINE === '1';

async function disposable<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-perf-s0-'));
  try {
    return await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function report(name: string, result: unknown): void {
  console.log(`${name} ${JSON.stringify(result)}`);
}

it('pins S0 synthetic inputs and fingerprint semantics', () => {
  const inputs = {
    seed: PERFORMANCE_SEED,
    sessions: SESSION_SIZES.map((size) => performanceFingerprint(sessionFixture(size))),
    histories: HISTORY_SIZES.map((size) => performanceFingerprint(historyFixture(size))),
    longJsonl: jsonlFingerprint(longTranscriptJsonl()),
    frames: performanceFingerprint(streamingFixture()),
    requests: PAGE_REQUESTS
  };
  report('S0.inputs', inputs);
  expect(performanceFingerprint(inputs)).toBe('2394e78afee8493ef404a8af6c4606ad8da7f5ac66ea7239e6fe732a2d862487');
  expect(performanceFingerprint({ b: '雪', a: [1, 2] })).toBe(performanceFingerprint({ a: [1, 2], b: '雪' }));
  expect(performanceFingerprint([1, 2])).not.toBe(performanceFingerprint([2, 1]));
  expect(sessionFixture(50, PERFORMANCE_SEED + 1)).not.toEqual(sessionFixture(50));
});

it.each(SESSION_SIZES)('measures S0 session index (%i sessions)', async (size) => {
  await disposable(async (dir) => {
    const file = path.join(dir, 'sessions.json');
    await fs.writeFile(file, JSON.stringify(sessionFixture(size)), 'utf8');
    const store = new SessionStore(dir);
    const search = new SearchIndex(dir, { store, log: () => undefined });
    const backfill = vi.spyOn(search as unknown as { backfill(): Promise<void> }, 'backfill');
    const read = vi.spyOn(fs, 'readFile');
    const rename = vi.spyOn(fs, 'rename');
    let db: DatabaseSync | undefined;
    try {
      const loaded = await store.load();
      const cold = { wholeIndexReads: read.mock.calls.filter(([name]) => name === file).length, loadedRows: loaded.length };
      expect(cold).toEqual({ wholeIndexReads: 1, loadedRows: size });
      const bootFingerprint = performanceFingerprint(loaded);
      await search.init();
      expect(search.available).toBe(true);
      // init schedules real backfill without awaiting it. Keep its writes outside the measured steps.
      expect(backfill).toHaveBeenCalledOnce();
      const backfillResult = backfill.mock.results[0];
      if (backfillResult?.type !== 'return' || !(backfillResult.value instanceof Promise)) {
        throw new Error('Missing search backfill completion');
      }
      await backfillResult.value;
      db = new DatabaseSync(path.join(dir, 'search.db'));
      // BEFORE INSERT includes conflicting upserts; AFTER triggers count actual logical row mutations.
      db.exec(`
        CREATE TABLE perf_attempts (sessionId TEXT);
        CREATE TRIGGER perf_attempt BEFORE INSERT ON session_meta BEGIN INSERT INTO perf_attempts VALUES (new.sessionId); END;
        CREATE TABLE perf_mutations (op TEXT, sessionId TEXT);
        CREATE TRIGGER perf_insert AFTER INSERT ON session_meta BEGIN INSERT INTO perf_mutations VALUES ('insert', new.sessionId); END;
        CREATE TRIGGER perf_update AFTER UPDATE ON session_meta BEGIN INSERT INTO perf_mutations VALUES ('update', new.sessionId); END;
        CREATE TRIGGER perf_delete AFTER DELETE ON session_meta BEGIN INSERT INTO perf_mutations VALUES ('delete', old.sessionId); END;
      `);
      store.hooks.onRemove = (id) => search.dropSession(id);
      const id = `perf-session-${size / 2}`;
      const target = store.get(id);
      expect(target).toBeDefined();
      if (!target) throw new Error('Missing session fixture target');
      const steps = [];
      const outputs = [];
      for (const [step, run] of [
        ['status', () => store.upsert({ ...target, status: 'stopped' })],
        ['title', () => {
          const current: SessionMeta = store.get(id) ?? target;
          return store.upsert({ ...current, title: 'synthetic revised title' });
        }],
        ['delete', () => store.remove(id)]
      ] as const) {
        rename.mockClear();
        db.exec('DELETE FROM perf_mutations; DELETE FROM perf_attempts');
        await run();
        // Same real search operation as the desktop publication callback, not the publisher itself.
        search.syncMeta(store.list());
        const persisted: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
        expect(persisted).toEqual(store.list());
        const metadata = db.prepare('SELECT sessionId, title, goal, context FROM session_meta ORDER BY sessionId').all();
        const mutations = db.prepare('SELECT op, sessionId FROM perf_mutations ORDER BY rowid').all();
        const attempts = db.prepare('SELECT sessionId FROM perf_attempts').all();
        steps.push({ step, indexRenames: rename.mock.calls.filter(([, dest]) => dest === file).length, persistedRows: store.list().length, searchUpsertAttempts: attempts.length, mutations });
        outputs.push({ step, persisted, metadata });
      }
      const output = performanceFingerprint({ bootFingerprint, outputs });
      report('S0.session-index', { size, cold, steps, output });
      expect(output).toBe(size === 50
        ? 'dc6fde102dc45db255ddf39a718c529383ad19534dbbd4a616b872ba298c9cc8'
        : '91675c245fa52f56204ebedbddbcfb33866800776d50c70047f9361d186b8240');
      if (assertBaselineCounts) {
        expect(steps).toEqual([
          { step: 'status', indexRenames: 1, persistedRows: size, searchUpsertAttempts: size, mutations: [] },
          { step: 'title', indexRenames: 1, persistedRows: size, searchUpsertAttempts: size, mutations: [{ op: 'update', sessionId: id }] },
          { step: 'delete', indexRenames: 1, persistedRows: size - 1, searchUpsertAttempts: size - 1, mutations: [{ op: 'delete', sessionId: id }] }
        ]);
      }
    } finally {
      rename.mockRestore();
      read.mockRestore();
      backfill.mockRestore();
      db?.close();
      search.close();
    }
  });
});

it('measures S0 transcript full reads and 100-item pages', async () => {
  await disposable(async (dir) => {
    const warnings: string[] = [];
    const store = new SessionStore(dir, (level, message) => {
      if (level === 'warn') warnings.push(message);
    });
    const file = path.join(store.sessionDir(LONG_SESSION_ID), 'transcript.jsonl');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const jsonl = longTranscriptJsonl();
    await fs.writeFile(file, jsonl, 'utf8');
    const read = vi.spyOn(fs, 'readFile');
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const steps = [];
      const outputs = [];
      for (const phase of ['first-tail', 'repeat-tail', 'repeat-older'] as const) {
        parse.mockClear();
        read.mockClear();
        warnings.length = 0;
        // Baseline handler composition without the manager's live overlay or IPC.
        const items = await store.readTranscript(LONG_SESSION_ID);
        const page = transcriptPage(items, phase === 'repeat-older' ? PAGE_REQUESTS.older : PAGE_REQUESTS.tail);
        const reads = read.mock.calls.flatMap(([name], i) => name === file ? [read.mock.results[i]?.value] : []);
        const buffers: unknown[] = await Promise.all(reads);
        const wholeReadBytes = buffers.reduce<number>((sum, raw) => sum + (typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : 0), 0);
        const parseAttempts = parse.mock.calls.filter(([text]) => typeof text === 'string' && text.startsWith('{"id":"perf-item-')).length;
        steps.push({ phase, wholeReads: reads.length, wholeReadBytes, parseAttempts, skippedTailWarnings: warnings.filter((line) => line.includes('skipped 1 unparsable line(s)')).length, returned: page.items.length });
        outputs.push(page);
        expect(page).toMatchObject({ total: 20_000, start: phase === 'repeat-older' ? 9990 : 19_900 });
        expect(page.items).toHaveLength(100);
        expect(page.items[phase === 'repeat-older' ? 10 : 98]).toMatchObject({ text: phase === 'repeat-older' ? 'synthetic middle revision 雪' : 'synthetic tail revision 🧪' });
      }
      const output = performanceFingerprint(outputs);
      report('S0.transcript', { steps, output });
      expect(output).toBe('116f60d23c2548b56fa979116c27fac6e15fdc71a63c2dd7478482d966f57946');
      if (assertBaselineCounts) {
        for (const step of steps) expect(step).toMatchObject({ wholeReads: 1, wholeReadBytes: Buffer.byteLength(jsonl, 'utf8'), parseAttempts: 20_003, skippedTailWarnings: 1, returned: 100 });
      }
    } finally {
      parse.mockRestore();
      read.mockRestore();
    }
  });
});
