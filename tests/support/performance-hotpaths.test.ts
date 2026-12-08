/** Matched A/B workload. Time only the product calls; validate outputs outside the timed span.
 * Run in fresh alternating processes with VOCS_PERFORMANCE_REPORT=1. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { SearchIndex } from '../../src/main/search';
import { SessionStore } from '../../src/main/store';
import type { TranscriptItem } from '../../src/shared/types';
import { performanceFingerprint, sessionFixture } from './performance-fixture';

function report(workload: string, ms: number, output: unknown): void {
  if (process.env.VOCS_PERFORMANCE_REPORT === '1') console.log('PERF_SAMPLE ' + JSON.stringify({ workload, ms, digest: performanceFingerprint(output) }));
}

it('replays 100 frames against 20000 immutable historical messages', async () => {
  let frame: FrameRequestCallback | undefined;
  vi.stubGlobal('window', { harness: { platform: 'win32', invoke: vi.fn(), on: vi.fn() } });
  vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => { frame = run; return 1; });
  const { useStore } = await import('../../src/renderer/src/store');
  const history: TranscriptItem[] = Array.from({ length: 20_000 }, (_, i) => ({ id: `history-${i}`, kind: 'assistant', ts: i, text: 'closed' }));
  try {
    useStore.getState().replaceTranscript('perf', [...history, { id: 'live', kind: 'assistant', ts: 20_001, text: '' }]);
    const tick = () => {
      useStore.getState().applyEvent({ sessionId: 'perf', ts: 1, event: { type: 'item.delta', id: 'live', textDelta: 'x' } });
      frame!(0);
    };
    for (let i = 0; i < 5; i++) tick();
    const started = performance.now();
    for (let i = 0; i < 100; i++) tick();
    const ms = performance.now() - started;
    const items = useStore.getState().transcripts.perf;
    expect(items).toHaveLength(20_001);
    expect(items[0]).toBe(history[0]);
    expect(items.at(-1)).toMatchObject({ text: 'x'.repeat(105) });
    report('renderer-100-frames', ms, items);
    const beginAppend = performance.now();
    for (let i = 0; i < 100; i++) {
      useStore.getState().applyEvent({ sessionId: 'perf', ts: 1, event: { type: 'item.upsert', item: { id: `new-${i}`, kind: 'assistant', ts: i, text: 'new' } } });
    }
    const appendMs = performance.now() - beginAppend;
    const appended = useStore.getState().transcripts.perf;
    expect(appended).toHaveLength(20_101);
    expect(appended.at(-1)).toMatchObject({ id: 'new-99', text: 'new' });
    report('renderer-100-appends', appendMs, appended);
  } finally { useStore.setState({ transcripts: {} }); vi.unstubAllGlobals(); }
});

it('replays metadata updates and durable index writes for 500 sessions', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-perf-sample-'));
  const file = path.join(root, 'sessions.json');
  await fs.writeFile(file, JSON.stringify(sessionFixture(500)));
  const store = new SessionStore(root);
  await store.load();
  const search = new SearchIndex(root, { store, log: () => undefined });
  const backfill = vi.spyOn(search as unknown as { backfill(): Promise<void> }, 'backfill');
  try {
    await search.init();
    await backfill.mock.results[0]?.value;
    expect(search.available).toBe(true);
    const list = store.list();
    for (let i = 0; i < 5; i++) search.syncMeta(list);
    const beginSearch = performance.now();
    for (let i = 0; i < 100; i++) {
      list[10]!.title = `benchmarktitle${i}`;
      search.syncMeta(list);
    }
    const searchMs = performance.now() - beginSearch;
    const result = search.search({ q: 'benchmarktitle99' });
    expect(result.results.map((row) => row.sessionId)).toEqual(['perf-session-10']);
    report('search-100-updates', searchMs, result.results);
    for (let i = 0; i < 5; i++) await store.upsert(list[10]!);
    const beginWrite = performance.now();
    for (let i = 0; i < 20; i++) {
      list[10]!.title = `persistedtitle${i}`;
      await store.upsert(list[10]!);
    }
    const writeMs = performance.now() - beginWrite;
    const saved: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(saved).toEqual(store.list());
    report('persistence-20-writes', writeMs, saved);
  } finally {
    search.close(); backfill.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});
