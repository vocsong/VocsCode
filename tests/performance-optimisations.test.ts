/**
 * Integrated regression and work-count proof suite for the whole-app performance optimizations:
 * - PERF-01: O(1) SessionStore map + SearchIndex delta sync + renderer SessionMeta identity
 * - PERF-02A: single-write settled transcript persistence + retry on failure
 * - PERF-02B: byte-offset indexed transcript paging (reads & decodes only the requested window)
 * - PERF-03: lazy terminal snapshot hydration (0 HeadlessTerminals created on load)
 * - PERF-05: O(1) incremental renderer streaming (store + groupTranscript + sessionUsageStats)
 * - PERF-06: SingleFlight read deduplication
 * - PERF-08: demand-driven ProcessTracker polling (0 Hz while idle, deduped summary push)
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SingleFlight } from '../src/main/git/singleflight';
import { ProcessTracker } from '../src/main/process-tracker';
import { removeWrittenFile } from '../src/main/util/fs';
import { SearchIndex } from '../src/main/search';
import { SessionManager } from '../src/main/session-manager';
import { defaultSettings, type SettingsStore } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import { TerminalManager } from '../src/main/terminal';
import type { AnalyticsStore } from '../src/main/analytics';
import type { RuntimeResolver } from '../src/main/runtime';
import { emptyUsage } from '../src/main/models/static-models';
import { groupTranscript, chunkDeltaStart } from '../src/renderer/src/components/transcript/grouping';
import { sessionUsageStats } from '../src/renderer/src/session-usage';
import { singlePaneLayout } from '../src/renderer/src/panes';
import { useStore } from '../src/renderer/src/store';
import { transcriptPage } from '../src/shared/transcript-page';
import type { SessionMeta, TranscriptItem } from '../src/shared/types';
import {
  EPOCH,
  LONG_SESSION_ID,
  PAGE_REQUESTS,
  historyFixture,
  longTranscriptJsonl,
  performanceFingerprint,
  sessionFixture,
  streamingFixture
} from './support/performance-fixture';

async function withTempDir<T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('whole-app performance optimisations', () => {
  it('PERF-01: SearchIndex syncMeta touches only changed rows (0 on status, 1 on title, 0 on delete) with identical fingerprint', async () => {
    await withTempDir('vocs-perf-opt-s1-', async (dir) => {
      const file = path.join(dir, 'sessions.json');
      await fs.writeFile(file, JSON.stringify(sessionFixture(500)), 'utf8');
      const store = new SessionStore(dir);
      const search = new SearchIndex(dir, { store, log: () => undefined });
      let db: DatabaseSync | undefined;
      try {
        const loaded = await store.load();
        const bootFingerprint = performanceFingerprint(loaded);
        await search.init();
        // Wait for initial backfill to settle before measuring incremental syncMeta calls.
        const deadline = Date.now() + 10_000;
        db = new DatabaseSync(path.join(dir, 'search.db'));
        while (Date.now() < deadline) {
          const row = db.prepare('SELECT COUNT(*) AS count FROM session_meta').get() as { count: number };
          if (row.count === 500) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        db.exec(`
          CREATE TABLE opt_attempts (sessionId TEXT);
          CREATE TRIGGER opt_attempt BEFORE INSERT ON session_meta BEGIN INSERT INTO opt_attempts VALUES (new.sessionId); END;
        `);
        store.hooks.onRemove = (id) => { void search.dropSession(id); };
        const id = 'perf-session-250';
        const target = store.get(id);
        expect(target?.id).toBe(id);
        if (!target) return;

        const counts: Record<string, number> = {};
        const outputs: unknown[] = [];
        for (const [step, run] of [
          ['status', () => store.upsert({ ...target, status: 'stopped' })],
          ['title', () => store.upsert({ ...(store.get(id) ?? target), title: 'synthetic revised title' })],
          ['delete', () => store.remove(id)]
        ] as const) {
          db.exec('DELETE FROM opt_attempts');
          await run();
          await search.syncMeta(store.list());
          const attempts = db.prepare('SELECT sessionId FROM opt_attempts').all();
          counts[step] = attempts.length;
          const persisted: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
          const metadata = db.prepare('SELECT sessionId, title, goal, context FROM session_meta ORDER BY sessionId').all();
          outputs.push({ step, persisted, metadata });
        }

        expect(counts).toEqual({ status: 0, title: 1, delete: 0 });
        expect(store.get(id)).toBeUndefined();
        expect(performanceFingerprint({ bootFingerprint, outputs })).toBe(
          '91675c245fa52f56204ebedbddbcfb33866800776d50c70047f9361d186b8240'
        );

        // Row-cached serialization: updating 1 session out of 499 stringifies only that 1 row.
        const stringifySpy = vi.spyOn(JSON, 'stringify');
        const other = store.get('perf-session-10');
        expect(other).toBeDefined();
        if (other) {
          await store.upsert({ ...other, title: 'single row cached write' });
          expect(stringifySpy).toHaveBeenCalledTimes(1);
          const reloaded = new SessionStore(dir);
          await reloaded.load();
          expect(reloaded.get('perf-session-10')?.title).toBe('single row cached write');
        }
        stringifySpy.mockRestore();
      } finally {
        db?.close();
        await search.close();
      }
    });
  });

  it('PERF-01: renderer setSessions preserves === identity of unchanged rows across 500 sessions', () => {
    const initial = sessionFixture(500);
    useStore.getState().setSessions(initial);
    const first = useStore.getState().sessions;
    expect(first).toHaveLength(500);

    const next = initial.map((s, i) => (i === 250 ? { ...s, status: 'running' as const } : { ...s }));
    useStore.getState().setSessions(next);
    const updated = useStore.getState().sessions;

    let preserved = 0;
    for (let i = 0; i < 500; i++) {
      if (updated[i] === first[i]) preserved++;
    }
    expect(preserved).toBe(499);
    expect(updated[250]?.status).toBe('running');
  });

  it('PERF-02B: byte-offset indexed paging reads only the requested window on a 20k transcript with exact S0 fingerprint parity', async () => {
    await withTempDir('vocs-perf-opt-s3-', async (dir) => {
      const store = new SessionStore(dir);
      await store.load();
      const meta: SessionMeta = {
        id: LONG_SESSION_ID,
        title: 'Long',
        createdAt: EPOCH,
        updatedAt: EPOCH,
        cwd: dir,
        config: { harness: 'pi', permissionMode: 'ask', projectRoot: dir },
        harnessRef: {},
        status: 'idle',
        usage: emptyUsage()
      };
      await store.upsert(meta);
      const file = path.join(store.sessionDir(LONG_SESSION_ID), 'transcript.jsonl');
      await fs.mkdir(path.dirname(file), { recursive: true });
      const jsonl = longTranscriptJsonl();
      const totalBytes = Buffer.byteLength(jsonl, 'utf8');
      await fs.writeFile(file, jsonl, 'utf8');

      const manager = new SessionManager({
        store,
        settings: { get: () => defaultSettings() } as SettingsStore,
        runtime: {} as RuntimeResolver,
        analytics: { recordUserMessage: vi.fn(), touchSession: vi.fn() } as unknown as AnalyticsStore,
        getSecret: async () => undefined,
        pushEvent: vi.fn(),
        pushSessions: vi.fn(),
        notify: vi.fn(),
        log: vi.fn()
      });

      const parseSpy = vi.spyOn(JSON, 'parse');
      const realOpen = fs.open.bind(fs);
      try {
        // Cold call builds the disposable byte-offset index once.
        const firstTail = await manager.transcriptPage(LONG_SESSION_ID, PAGE_REQUESTS.tail);
        expect(firstTail.total).toBe(20_000);
        expect(firstTail.items).toHaveLength(100);

        // Warm tail and warm older middle pages should parse ~100 items, never 20,000, and read < 64 KB.
        const readBytesByPhase: number[] = [];
        const parsesByPhase: number[] = [];
        const pages = [firstTail];
        for (const req of [PAGE_REQUESTS.tail, PAGE_REQUESTS.older] as const) {
          parseSpy.mockClear();
          let bytesRead = 0;
          const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
            const fh = await realOpen(...args);
            const origRead = fh.read.bind(fh);
            fh.read = (async (...readArgs: Parameters<typeof fh.read>) => {
              const res = await origRead(...readArgs);
              bytesRead += res.bytesRead;
              return res;
            }) as typeof fh.read;
            return fh;
          });
          const page = await manager.transcriptPage(LONG_SESSION_ID, req);
          openSpy.mockRestore();
          pages.push(page);
          readBytesByPhase.push(bytesRead);
          parsesByPhase.push(
            parseSpy.mock.calls.filter(([text]) => typeof text === 'string' && text.startsWith('{"id":"perf-item-')).length
          );
        }

        // Exact S0 output fingerprint parity (strip seq which is SessionManager's live floor).
        const stripped = pages.map(({ seq: _seq, ...rest }) => rest);
        expect(performanceFingerprint(stripped)).toBe(
          '116f60d23c2548b56fa979116c27fac6e15fdc71a63c2dd7478482d966f57946'
        );
        // Warm reads stay orders of magnitude smaller than the 2.26 MB file.
        expect(totalBytes).toBeGreaterThan(2_000_000);
        for (const bytes of readBytesByPhase) expect(bytes).toBeLessThan(64 * 1024);
        for (const count of parsesByPhase) expect(count).toBe(100);

        // Incremental append updates the cached index without losing parity with full readTranscript.
        const appended: TranscriptItem = { id: 'perf-item-new', kind: 'assistant', ts: EPOCH + 30_000, text: 'appended' };
        await store.appendTranscript(LONG_SESSION_ID, appended);
        const afterAppend = await manager.transcriptPage(LONG_SESSION_ID, { limit: 5 });
        const baselineFull = transcriptPage(await store.readTranscript(LONG_SESSION_ID), { limit: 5 });
        expect({ ...afterAppend, seq: undefined }).toEqual({ ...baselineFull, seq: undefined });
      } finally {
        await manager.flushPendingPersists();
      }
    });
  });

  it('PERF-05: incremental streaming over 20k history touches 0 closed rows and matches full recompute identically', () => {
    const prevRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = (cb) => {
      cb(0);
      return 1;
    };
    try {
      const history = historyFixture(20_000);
      // Wrap closed items in proxies that count property reads during streaming frames 2..100.
      let closedReads = 0;
      let counting = false;
      const watchedHistory = history.map((item) => new Proxy(item, {
        get(target, prop, receiver) {
          if (counting) closedReads++;
          return Reflect.get(target, prop, receiver);
        }
      }));

      useStore.setState((s) => ({ layout: singlePaneLayout(LONG_SESSION_ID), transcripts: { ...s.transcripts, [LONG_SESSION_ID]: watchedHistory } }));
      const store = useStore.getState();
      const frames = streamingFixture();
      // Apply the two initial open-tail upserts and first delta to warm the caches.
      for (let i = 0; i < 3; i++) {
        const frame = frames[i];
        if (frame) store.applyEvent(frame);
      }
      const itemsBefore = useStore.getState().transcripts[LONG_SESSION_ID] ?? [];
      const chunksBefore = groupTranscript(itemsBefore);
      const perfSession = sessionFixture(50)[0];
      if (!perfSession) throw new Error('Missing fixture session');
      const usageBefore = sessionUsageStats(perfSession, itemsBefore);
      // The open tail contains the two live items (`perf-live-tool` + `perf-live-answer`);
      // every chunk before the open tail is closed and must never be visited or reallocated.
      const closedChunkCount = chunksBefore.length - 2;
      expect(closedChunkCount).toBe(20_000);

      // Now stream the remaining 99 deltas with closed-row read counting active.
      counting = true;
      let prevChunks = chunksBefore;
      let lastChunks = chunksBefore;
      let lastUsage = usageBefore;
      for (let i = 3; i < frames.length; i++) {
        const frame = frames[i];
        if (!frame) continue;
        store.applyEvent(frame);
        const nextItems = useStore.getState().transcripts[LONG_SESSION_ID] ?? [];
        lastChunks = groupTranscript(nextItems);
        lastUsage = sessionUsageStats(perfSession, nextItems);
        expect(chunkDeltaStart(lastChunks, prevChunks)).toBe(closedChunkCount);
        prevChunks = lastChunks;
      }
      counting = false;

      expect(closedReads).toBe(0);
      // Strict === reference identity preserved for every closed chunk across all 99 streaming frames.
      for (let i = 0; i < closedChunkCount; i++) {
        expect(lastChunks[i]).toBe(chunksBefore[i]);
      }
      // Exact parity against a fresh uncached recompute on a detached array copy.
      const finalItems = useStore.getState().transcripts[LONG_SESSION_ID] ?? [];
      const freshCopy = finalItems.map((item) => ({ ...item }));
      expect(lastChunks).toEqual(groupTranscript(freshCopy));
      expect(lastUsage).toEqual(sessionUsageStats(perfSession, freshCopy));
    } finally {
      globalThis.requestAnimationFrame = prevRaf;
    }
  });

  it('PERF-03: TerminalManager.load defers HeadlessTerminal hydration for persisted tabs and preserves snapshots on dispose', async () => {
    await withTempDir('vocs-perf-opt-term-', async (dir) => {
      // Seed 10 persisted terminal snapshot files.
      for (let i = 0; i < 10; i++) {
        await fs.writeFile(
          path.join(dir, `t_${i}.json`),
          JSON.stringify({
            info: {
              id: `t_${i}`,
              sessionId: 's1',
              title: `Shell ${i}`,
              cwd: dir,
              shell: 'pwsh',
              createdAt: EPOCH + i,
              alive: false
            },
            cols: 80,
            rows: 24,
            snapshot: `prompt-${i}$ echo hi\r\nhi\r\n`
          }),
          'utf8'
        );
      }

      const mgr = new TerminalManager({
        dir,
        settings: () => defaultSettings().terminal,
        version: '0.0.0-test',
        cwdOf: () => dir,
        push: () => undefined,
        log: () => undefined
      });
      await mgr.load();
      expect(mgr.list().filter((t) => t.sessionId === 's1')).toHaveLength(10);

      // Inspect internal state: none of the 10 tabs should have hydrated a HeadlessTerminal yet.
      const terms = (mgr as unknown as { terms: Map<string, { screen: unknown; pendingSnapshot: string | null }> }).terms;
      for (const tab of terms.values()) {
        expect(tab.screen).toBeNull();
        expect(tab.pendingSnapshot).toContain('echo hi');
      }

      // Snapshotting ONE tab hydrates only that tab and leaves the other 9 untouched.
      const snap = await mgr.snapshot('t_3', 200);
      expect(snap?.snapshot).toContain('prompt-3$');
      expect(terms.get('t_3')?.screen).not.toBeNull();
      let stillUnhydrated = 0;
      for (const [id, tab] of terms.entries()) {
        if (id !== 't_3' && tab.screen === null) stillUnhydrated++;
      }
      expect(stillUnhydrated).toBe(9);

      // Persist writes all 10 tabs cleanly without hydrating the 9 untouched tabs.
      await mgr.persist();
      for (const [id, tab] of terms.entries()) {
        if (id !== 't_3') expect(tab.screen).toBeNull();
      }
      const untouchedRaw = JSON.parse(await fs.readFile(path.join(dir, 't_7.json'), 'utf8')) as { snapshot?: string };
      expect(untouchedRaw.snapshot).toContain('prompt-7$');
      await mgr.shutdown();
    });
  });

  it('PERF-06: SingleFlight coalesces concurrent identical work and isolates distinct keys', async () => {
    const sf = new SingleFlight<string>();
    let runsA = 0;
    let runsB = 0;
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => { releaseA = r; });

    const callersA = Array.from({ length: 8 }, () =>
      sf.run('repo-a:summary', async () => {
        runsA++;
        await gateA;
        return 'summary-a';
      })
    );
    const callerB = sf.run('repo-b:summary', async () => {
      runsB++;
      return 'summary-b';
    });

    expect(await callerB).toBe('summary-b');
    expect(runsB).toBe(1);
    expect(runsA).toBe(1);
    releaseA();
    expect(await Promise.all(callersA)).toEqual(Array(8).fill('summary-a'));
    expect(runsA).toBe(1);
  });

  it('PERF-08: ProcessTracker stops periodic snapshots while idle and resumes on wake()', async () => {
    await withTempDir('vocs-perf-opt-proc-', async (dir) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
      let snapshots = 0;
      let summaryPushes = 0;
      let busy = false;
      const registryFile = path.join(dir, 'processes.json');
      const tracker = new ProcessTracker({
        source: {
          snapshot: async () => {
            snapshots++;
            return [];
          },
          commandLines: async () => new Map(),
          close: () => undefined
        },
        rootPid: 1,
        internalPids: () => [1],
        registryFile,
        hasWork: () => busy,
        onSummary: () => {
          summaryPushes++;
        },
        log: () => undefined
      });
      try {
        tracker.start();
        // Startup snapshot fires at 2s; let it settle.
        await vi.advanceTimersByTimeAsync(2_100);
        expect(snapshots).toBe(1);
        const pushesAfterBoot = summaryPushes;

        // 60 seconds of complete idle produces 0 additional OS snapshots and 0 redundant pushes.
        await vi.advanceTimersByTimeAsync(60_000);
        expect(snapshots).toBe(1);
        expect(summaryPushes).toBe(pushesAfterBoot);

        // Once work becomes active and wake() is called, polling resumes automatically.
        busy = true;
        tracker.wake();
        await vi.advanceTimersByTimeAsync(20_000);
        expect(snapshots).toBeGreaterThanOrEqual(2);
      } finally {
        vi.useRealTimers();
        await tracker.close();
        // Queue cleanup behind the last atomic registry write before removing the directory.
        await removeWrittenFile(registryFile);
      }
    });
  });
});
