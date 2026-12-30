/**
 * Regression tests for the shared worker-thread SQLite engine (Slice 2 of #1022):
 *   - Shared worker serving SearchIndex (`search.db`) and MemoryStore (`memory.db`) with WAL/secure_delete pragmas
 *   - Priority lane scheduling (`interactive` > `write` > `background` preemption)
 *   - Bounded 3x auto-restart with exponential backoff and degraded state transition
 *   - Derived `search.db` graceful `available: false` degradation on missing sqlite or worker crash/degradation
 *   - Authoritative `memory.db` fail-closed write/forget rejection on crash/degradation
 *   - Drained shutdown barrier dropping queued background work while draining foreground writes
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import type { DiagnosticEventInput } from '../src/main/diagnostics';
import { MemoryStore } from '../src/main/intelligence/memory-store';
import { SearchIndex } from '../src/main/search';
import { SqliteWorkerHost } from '../src/main/sqlite/host';
import { isSqliteWorkerError } from '../src/main/sqlite/protocol';
import { SessionStore } from '../src/main/store';
import type { SessionMeta } from '../src/shared/types';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeMeta(id: string, title = `Session ${id}`): SessionMeta {
  return {
    id,
    title,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    config: { harness: 'native', permissionMode: 'ask', projectRoot: '/repo' },
    cwd: '/repo',
    status: 'idle',
    harnessRef: {},
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
  } as SessionMeta;
}

function createDiagnosticsRecorder() {
  const events: DiagnosticEventInput[] = [];
  return {
    events,
    diagnostics: {
      emit(input: DiagnosticEventInput): void {
        events.push(input);
      }
    }
  };
}

describe('SqliteWorkerHost & shared worker-thread SQLite', () => {
  it('serves both SearchIndex and MemoryStore from one shared worker with WAL and secure_delete pragmas', async () => {
    const dir = await makeTempDir('vocs-sqlite-shared-');
    const intelDir = path.join(dir, 'intelligence');
    const { events, diagnostics } = createDiagnosticsRecorder();
    const host = new SqliteWorkerHost({ diagnostics });
    cleanups.push(() => host.close());

    const store = new SessionStore(dir);
    await store.upsert(makeMeta('s1', 'Shared worker indexing'));
    await store.appendTranscript('s1', { id: 'u1', kind: 'user', ts: 10, text: 'verify shared worker sqlite indexing' });

    const search = new SearchIndex(dir, { store, log: () => undefined, worker: host });
    const memory = new MemoryStore(intelDir, { log: () => undefined, worker: host });
    cleanups.push(async () => {
      await search.close();
      await memory.close();
    });

    await Promise.all([search.init(), memory.init()]);
    expect(search.available).toBe(true);
    expect(memory.available).toBe(true);

    // Health check reports both DBs open inside the single shared worker.
    const health = await host.call('health', {}, 'interactive');
    expect(health.ok).toBe(true);
    expect(health.sqliteAvailable).toBe(true);
    expect(health.openDbs).toHaveLength(2);

    // Exercise search write + interactive query.
    await search.syncMeta(store.list());
    search.indexItem('s1', { id: 'u1', kind: 'user', ts: 10, text: 'verify shared worker sqlite indexing' });
    await search.flushNow();
    const searchRes = await search.search({ q: 'shared worker' });
    expect(searchRes.available).toBe(true);
    expect(searchRes.results.some((r) => r.sessionId === 's1')).toBe(true);

    // Exercise memory write + scoped interactive read + forget tombstone.
    const created = await memory.create(
      'proj_1',
      { type: 'episodic', kind: 'lesson', scope: 'project', state: 'candidate', title: 'Worker lesson', text: 'SQLite runs off the main thread.' },
      'agent:test'
    );
    expect(created).not.toBeNull();
    const hits = await memory.search({ projectId: 'proj_1', collectionIds: [], personal: false }, ['main', 'thread']);
    expect(hits.map((h) => h.record.id)).toEqual([created!.id]);
    expect(await memory.search({ projectId: 'proj_other', collectionIds: [], personal: false }, ['main', 'thread'])).toEqual([]);
    expect(await memory.forget(created!.id, 'human')).toBe(true);
    expect(await memory.getAny(created!.id)).toBeNull();
    expect(await memory.isTombstoned('proj_1', 'SQLite runs off the main thread.')).toBe(true);

    // Verify WAL mode on both DBs on disk.
    await search.close();
    await memory.close();
    await host.close();

    const searchInspect = new DatabaseSync(path.join(dir, 'search.db'), { readOnly: true });
    const memoryInspect = new DatabaseSync(path.join(intelDir, 'memory.db'), { readOnly: true });
    try {
      expect(searchInspect.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
      expect(memoryInspect.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    } finally {
      searchInspect.close();
      memoryInspect.close();
    }

    expect(events.some((e) => e.subsystem === 'sqlite' && e.event === 'sqlite.worker_ready')).toBe(true);
    expect(events.filter((e) => e.subsystem === 'sqlite' && e.event === 'sqlite.init')).toHaveLength(2);
    expect(events.some((e) => e.subsystem === 'sqlite' && e.event === 'sqlite.shutdown' && e.ok === true)).toBe(true);
  });

  it('schedules interactive and write lanes ahead of queued background backfill', async () => {
    const { events, diagnostics } = createDiagnosticsRecorder();
    const workerCode = `
      import { parentPort } from 'node:worker_threads';
      const executed = [];
      parentPort.postMessage({ type: 'ready', sqliteAvailable: true });
      parentPort.on('message', (req) => {
        if (req.op === 'close') {
          parentPort.postMessage({ id: req.id, ok: true, durationMs: 0, result: { ok: true, closedDbs: [] } });
          return;
        }
        const tag = req.params?.sessionId ?? req.op;
        const delayMs = tag === 'bg-active' ? 60 : 5;
        setTimeout(() => {
          executed.push(tag);
          parentPort.postMessage({
            id: req.id,
            ok: true,
            durationMs: delayMs,
            result: { ok: true, tag, executed: [...executed] }
          });
        }, delayMs);
      });
    `;

    const host = new SqliteWorkerHost({
      diagnostics,
      createWorker: () => new Worker(workerCode, { eval: true })
    });
    cleanups.push(() => host.close());
    await host.ensureStarted();

    const completionOrder: string[] = [];
    const track = (label: string, p: Promise<unknown>) =>
      p.then(() => {
        completionOrder.push(label);
      });

    // Queue one active background op (takes 60ms) + 3 more background ops behind it.
    const bg0 = track('bg-active', host.call('search.deleteFileCoverage', { dbPath: 'a', sessionId: 'bg-active' }, 'background'));
    const bg1 = track('bg-1', host.call('search.deleteFileCoverage', { dbPath: 'a', sessionId: 'bg-1' }, 'background'));
    const bg2 = track('bg-2', host.call('search.deleteFileCoverage', { dbPath: 'a', sessionId: 'bg-2' }, 'background'));
    const bg3 = track('bg-3', host.call('search.deleteFileCoverage', { dbPath: 'a', sessionId: 'bg-3' }, 'background'));

    // While bg-active is in-flight, submit write and interactive ops.
    const w1 = track('write-1', host.call('search.deleteFileCoverage', { dbPath: 'a', sessionId: 'write-1' }, 'write'));
    const i1 = track('interactive-1', host.call('search.deleteFileCoverage', { dbPath: 'a', sessionId: 'interactive-1' }, 'interactive'));
    const w2 = track('write-2', host.call('search.deleteFileCoverage', { dbPath: 'a', sessionId: 'write-2' }, 'write'));
    const i2 = track('interactive-2', host.call('search.deleteFileCoverage', { dbPath: 'a', sessionId: 'interactive-2' }, 'interactive'));

    await Promise.all([bg0, bg1, bg2, bg3, w1, i1, w2, i2]);

    // Active bg-active finishes first; then interactive preempts write, and both preempt queued background.
    expect(completionOrder).toEqual([
      'bg-active',
      'interactive-1',
      'interactive-2',
      'write-1',
      'write-2',
      'bg-1',
      'bg-2',
      'bg-3'
    ]);

    // The 60ms op also emits a slow_query diagnostic event (>= 50ms threshold).
    expect(events.some((e) => e.subsystem === 'sqlite' && e.event === 'sqlite.slow_query')).toBe(true);
  });

  it('auto-restarts up to 3 times with exponential backoff and degrades once budget is exhausted', async () => {
    const { events, diagnostics } = createDiagnosticsRecorder();
    let spawnCount = 0;
    const workerCode = `
      import { parentPort, workerData } from 'node:worker_threads';
      parentPort.postMessage({ type: 'ready', sqliteAvailable: true });
      parentPort.on('message', (req) => {
        if (req.op === 'close') {
          parentPort.postMessage({ id: req.id, ok: true, durationMs: 0, result: { ok: true, closedDbs: [] } });
          return;
        }
        if (req.params?.sessionId === 'crash-now') {
          process.exit(17);
        }
        parentPort.postMessage({
          id: req.id,
          ok: true,
          durationMs: 1,
          result: { ok: true, sqliteAvailable: true, openDbs: ['spawn-' + workerData.spawnId], uptimeMs: 1 }
        });
      });
    `;

    const host = new SqliteWorkerHost({
      diagnostics,
      maxRestarts: 3,
      restartBackoffBaseMs: 25,
      createWorker: () => {
        spawnCount++;
        return new Worker(workerCode, { eval: true, workerData: { spawnId: spawnCount } });
      }
    });
    cleanups.push(() => host.close());

    // Initial spawn (spawn 1) works.
    expect((await host.call('health', {}, 'interactive')).openDbs).toEqual(['spawn-1']);

    // Crash 1 -> restarts (1/3, backoff 25ms) -> spawn 2 works.
    await expect(host.call('search.deleteFileCoverage', { dbPath: 'a', sessionId: 'crash-now' }, 'write')).rejects.toMatchObject({
      code: 'WORKER_CRASHED'
    });
    expect(host.restarts).toBe(1);
    expect(host.degraded).toBe(false);
    expect((await host.call('health', {}, 'interactive')).openDbs).toEqual(['spawn-2']);

    // Crash 2 -> restarts (2/3, backoff 50ms) -> spawn 3 works.
    await expect(host.call('search.deleteFileCoverage', { dbPath: 'a', sessionId: 'crash-now' }, 'write')).rejects.toMatchObject({
      code: 'WORKER_CRASHED'
    });
    expect(host.restarts).toBe(2);
    expect(host.degraded).toBe(false);
    expect((await host.call('health', {}, 'interactive')).openDbs).toEqual(['spawn-3']);

    // Crash 3 -> restarts (3/3, backoff 100ms) -> spawn 4 works.
    await expect(host.call('search.deleteFileCoverage', { dbPath: 'a', sessionId: 'crash-now' }, 'write')).rejects.toMatchObject({
      code: 'WORKER_CRASHED'
    });
    expect(host.restarts).toBe(3);
    expect(host.degraded).toBe(false);
    expect((await host.call('health', {}, 'interactive')).openDbs).toEqual(['spawn-4']);

    // Crash 4 -> restart budget exhausted -> host becomes degraded, no 5th spawn.
    await expect(host.call('search.deleteFileCoverage', { dbPath: 'a', sessionId: 'crash-now' }, 'write')).rejects.toMatchObject({
      code: 'WORKER_CRASHED'
    });
    expect(host.restarts).toBe(3);
    expect(host.degraded).toBe(true);
    expect(host.state).toBe('degraded');
    expect(spawnCount).toBe(4);

    // Subsequent calls fail immediately without spawning.
    await expect(host.call('health', {}, 'interactive')).rejects.toMatchObject({ code: 'WORKER_CRASHED' });
    expect(spawnCount).toBe(4);

    // Verify exponential backoff metadata (25 -> 50 -> 100) and degraded event in diagnostics.
    const restartBackoffs = events
      .filter((e) => e.event === 'sqlite.worker_restart')
      .map((e) => e.meta?.backoffMs);
    expect(restartBackoffs).toEqual([25, 50, 100]);
    expect(events.some((e) => e.event === 'sqlite.worker_degraded' && e.ok === false)).toBe(true);
  });

  it('degrades SearchIndex gracefully when node:sqlite is unavailable and fails MemoryStore closed', async () => {
    const dir = await makeTempDir('vocs-sqlite-unavail-');
    const host = new SqliteWorkerHost({ simulateUnavailable: true });
    cleanups.push(() => host.close());

    const store = new SessionStore(dir);
    await store.upsert(makeMeta('s1', 'Unavailable test'));
    const search = new SearchIndex(dir, { store, log: () => undefined, worker: host });
    const memory = new MemoryStore(path.join(dir, 'intelligence'), { log: () => undefined, worker: host });

    await search.init();
    await memory.init();

    // Derived search.db degrades cleanly: available=false, empty results, no throws.
    expect(search.available).toBe(false);
    expect(await search.search({ q: 'Unavailable' })).toEqual({ available: false, results: [] });
    expect(await search.recall({ q: 'Unavailable', sessionIds: ['s1'] })).toEqual({
      available: false,
      partial: false,
      results: []
    });
    await expect(search.syncMeta(store.list())).resolves.toBeUndefined();
    await expect(search.dropSession('s1')).resolves.toBeUndefined();

    // Authoritative memory.db reports unavailable and fails closed on mutations.
    expect(memory.available).toBe(false);
    expect(memory.reason).toContain('node:sqlite is unavailable');
    let caught: unknown;
    try {
      await memory.create(
        'proj_1',
        { type: 'episodic', kind: 'lesson', scope: 'project', state: 'candidate', title: 'T', text: 'Body' },
        'agent:test'
      );
    } catch (error) {
      caught = error;
    }
    expect(isSqliteWorkerError(caught) && caught.code === 'SQLITE_UNAVAILABLE').toBe(true);
  });

  it('fails MemoryStore writes/forgets closed on worker crash and degradation while SearchIndex degrades gracefully', async () => {
    const dir = await makeTempDir('vocs-sqlite-failclosed-');
    // Crash on memory.forgetWithDerived and memory.create after open succeeds.
    const workerCode = `
      import { parentPort } from 'node:worker_threads';
      parentPort.postMessage({ type: 'ready', sqliteAvailable: true });
      parentPort.on('message', (req) => {
        if (req.op === 'search.open') {
          parentPort.postMessage({ id: req.id, ok: true, durationMs: 1, result: { available: true, existingMeta: [] } });
          return;
        }
        if (req.op === 'memory.open') {
          parentPort.postMessage({ id: req.id, ok: true, durationMs: 1, result: { available: true } });
          return;
        }
        if (req.op === 'close' || req.op === 'search.close' || req.op === 'memory.close') {
          parentPort.postMessage({ id: req.id, ok: true, durationMs: 0, result: { ok: true, closed: true, closedDbs: [] } });
          return;
        }
        if (req.op === 'memory.create' || req.op === 'memory.forgetWithDerived') {
          process.exit(42);
        }
        parentPort.postMessage({ id: req.id, ok: true, durationMs: 1, result: { metaRows: [], bodyRows: [], sessionIds: [] } });
      });
    `;

    const host = new SqliteWorkerHost({
      maxRestarts: 0,
      createWorker: () => new Worker(workerCode, { eval: true })
    });
    cleanups.push(() => host.close());

    const store = new SessionStore(dir);
    await store.upsert(makeMeta('s1', 'Crash resilience'));
    const search = new SearchIndex(dir, { store, log: () => undefined, worker: host });
    const memory = new MemoryStore(path.join(dir, 'intelligence'), { log: () => undefined, worker: host });

    await search.init();
    await memory.init();
    expect(search.available).toBe(true);
    expect(memory.available).toBe(true);

    // Authoritative memory write crashes worker -> rejects fail-closed with WORKER_CRASHED, host degrades (maxRestarts: 0).
    await expect(
      memory.create(
        'proj_1',
        { type: 'episodic', kind: 'lesson', scope: 'project', state: 'candidate', title: 'Important', text: 'Must not silently drop' },
        'agent:test'
      )
    ).rejects.toMatchObject({ code: 'WORKER_CRASHED' });

    expect(host.degraded).toBe(true);
    expect(memory.available).toBe(false);
    expect(search.available).toBe(false);

    // Subsequent memory forget MUST fail closed (never silently return false).
    await expect(memory.forget('mem_abc123', 'human')).rejects.toMatchObject({ code: 'WORKER_CRASHED' });

    // Derived search degrades gracefully without throwing.
    expect(await search.search({ q: 'resilience' })).toEqual({ available: false, results: [] });
    expect(await search.recall({ q: 'resilience', sessionIds: ['s1'] })).toEqual({
      available: false,
      partial: false,
      results: []
    });
  });

  it('drains in-flight foreground writes on close while dropping queued background backfill', async () => {
    const { events, diagnostics } = createDiagnosticsRecorder();
    const workerCode = `
      import { parentPort } from 'node:worker_threads';
      const seen = [];
      parentPort.postMessage({ type: 'ready', sqliteAvailable: true });
      parentPort.on('message', (req) => {
        if (req.op === 'close') {
          parentPort.postMessage({ id: req.id, ok: true, durationMs: 1, result: { ok: true, closedDbs: seen } });
          return;
        }
        const tag = req.params?.sessionId ?? req.op;
        const delayMs = tag === 'write-active' ? 40 : 10;
        setTimeout(() => {
          seen.push(tag);
          parentPort.postMessage({ id: req.id, ok: true, durationMs: delayMs, result: { ok: true } });
        }, delayMs);
      });
    `;

    const host = new SqliteWorkerHost({
      diagnostics,
      createWorker: () => new Worker(workerCode, { eval: true })
    });
    await host.ensureStarted();

    const activeWrite = host.call('search.deleteFileCoverage', { dbPath: 'a', sessionId: 'write-active' }, 'write');
    const queuedWrite = host.call('search.deleteFileCoverage', { dbPath: 'a', sessionId: 'write-queued' }, 'write');
    const bg1 = host.call('search.deleteFileCoverage', { dbPath: 'a', sessionId: 'bg-1' }, 'background');
    const bg2 = host.call('search.deleteFileCoverage', { dbPath: 'a', sessionId: 'bg-2' }, 'background');
    const bg1Rejected = expect(bg1).rejects.toMatchObject({ code: 'SHUTDOWN' });
    const bg2Rejected = expect(bg2).rejects.toMatchObject({ code: 'SHUTDOWN' });

    // Begin drained shutdown while write-active is running, write-queued is waiting, and bg-1/bg-2 are queued.
    const closing = host.close(2000);

    // New requests after close starts must reject immediately with SHUTDOWN.
    await expect(host.call('health', {}, 'interactive')).rejects.toMatchObject({ code: 'SHUTDOWN' });

    // Queued background tasks are dropped immediately with SHUTDOWN.
    await bg1Rejected;
    await bg2Rejected;

    // Active and queued foreground writes drain cleanly before worker exits.
    await expect(activeWrite).resolves.toEqual({ ok: true });
    await expect(queuedWrite).resolves.toEqual({ ok: true });
    await closing;

    expect(host.state).toBe('closed');
    const shutdownEvent = events.find((e) => e.event === 'sqlite.shutdown');
    expect(shutdownEvent).toMatchObject({
      subsystem: 'sqlite',
      ok: true,
      meta: { droppedBackground: 2, drained: 2, timedOut: false }
    });
  });

  it('enforces close deadline when a worker operation hangs', async () => {
    const { events, diagnostics } = createDiagnosticsRecorder();
    const workerCode = `
      import { parentPort } from 'node:worker_threads';
      parentPort.postMessage({ type: 'ready', sqliteAvailable: true });
      parentPort.on('message', () => {
        // Deliberately never respond to simulate a stuck SQLite operation.
      });
    `;

    const host = new SqliteWorkerHost({
      diagnostics,
      createWorker: () => new Worker(workerCode, { eval: true })
    });
    await host.ensureStarted();

    const stuck = host.call('health', {}, 'interactive');
    const stuckRejected = expect(stuck).rejects.toMatchObject({ code: 'SHUTDOWN' });
    const t0 = performance.now();
    await host.close(80);
    const elapsed = performance.now() - t0;

    await stuckRejected;
    expect(host.state).toBe('closed');
    expect(elapsed).toBeLessThan(1500);
    expect(events.some((e) => e.event === 'sqlite.shutdown' && e.meta?.timedOut === true)).toBe(true);
  });
});
