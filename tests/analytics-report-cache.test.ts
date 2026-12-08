/**
 * The execution-log reports are the analytics store's most expensive reads: a large log takes
 * hundreds of milliseconds per range on the main process. These pin the report cache's contract
 * and that the relay snapshot, built one range at a time, is the snapshot of the moment it started.
 */
import os from 'node:os';
import path from 'node:path';
import fsSync, { promises as fs } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { AnalyticsStore } from '../src/main/analytics';
import { SNAPSHOT_RANGES } from '../src/shared/analytics/snapshot';
import type { SessionMeta, TranscriptItem } from '../src/shared/types';

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

const NOW = Date.UTC(2026, 10, 20, 12);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const META = { appVersion: '0.0.0-test', platform: 'test x64' };
const log = () => undefined;

function session(id: string): SessionMeta {
  return {
    id,
    title: `Session ${id}`,
    createdAt: NOW - 40 * DAY,
    updatedAt: NOW - HOUR,
    config: { harness: 'pi', permissionMode: 'ask', projectRoot: '/repo' },
    cwd: '/repo',
    status: 'idle',
    harnessRef: {},
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
  };
}

function tool(id: string, ts: number, overrides: Partial<Extract<TranscriptItem, { kind: 'tool' }>> = {}): Extract<TranscriptItem, { kind: 'tool' }> {
  return { id, kind: 'tool', ts, name: 'bash', status: 'done', durationMs: 120, input: { command: 'ls' }, ...overrides };
}

async function storeWithCalls(): Promise<{ store: AnalyticsStore; meta: SessionMeta }> {
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'vocs-analytics-cache-'));
  dirs.push(dir);
  const store = new AnalyticsStore(dir, { log });
  const meta = session('s1');
  await store.load([meta]);
  // Calls 1 h, 10 d and 40 d old, so the 7, 30 and all-time ranges each see a different count.
  store.recordToolCall('s1', tool('a', NOW - HOUR), NOW - HOUR);
  store.recordToolCall('s1', tool('b', NOW - 10 * DAY, { status: 'error', output: 'Command exited with code 1' }), NOW - 10 * DAY);
  store.recordToolCall('s1', tool('c', NOW - 40 * DAY), NOW - 40 * DAY);
  return { store, meta };
}

describe('analytics report cache', () => {
  it('holds one report: asking for another range rebuilds, so a rolling cutoff moves on', async () => {
    const { store } = await storeWithCalls();
    // A call 30 minutes inside the seven-day window at NOW, outside it an hour later.
    store.recordToolCall('s1', tool('edge', NOW - 7 * DAY + 30 * 60_000), NOW - 7 * DAY + 30 * 60_000);
    const week = store.reliability(7, NOW);
    expect(week.coverage.records).toBe(2);
    // The same range on the same day and log is served from the cache, however much later.
    expect(store.reliability(7, NOW + HOUR)).toBe(week);
    store.reliability(30, NOW + HOUR);
    const later = store.reliability(7, NOW + HOUR);
    expect(later).not.toBe(week);
    expect(later.coverage.records).toBe(1);
    // A new record is a new log version: the same range rebuilds and counts it.
    store.recordToolCall('s1', tool('d', NOW), NOW);
    const afterRecord = store.reliability(7, NOW + HOUR);
    expect(afterRecord).not.toBe(later);
    expect(afterRecord.coverage.records).toBe(2);
  });

  it('a refresh during a yielded snapshot rebuilds at its own time, and the snapshot does not overwrite it', async () => {
    const { store } = await storeWithCalls();
    // In the 30-day window at NOW, out of it 2 ms later.
    store.recordToolCall('s1', tool('edge30', NOW - 30 * DAY + 1), NOW - 30 * DAY + 1);
    // And one at the seven-day cutoff, cached as in range before the sync starts.
    store.recordToolCall('s1', tool('edge7', NOW - 7 * DAY), NOW - 7 * DAY);
    expect(store.reliability(7, NOW).coverage.records).toBe(2);
    let pauses = 0;
    let duringWeek = -1;
    let duringMonth: ReturnType<AnalyticsStore['reliability']> | undefined;
    await store.snapshotAsync(META, NOW, async () => {
      if (++pauses !== 1) return;
      duringWeek = store.summary(7, NOW + 1).reliability.coverage.records;
      duringMonth = store.summary(30, NOW + 2).reliability;
    });
    // The synchronous build would have run first and replaced the cached seven-day report.
    expect(duringWeek).toBe(1);
    expect(duringMonth?.coverage.records).toBe(3);
    // The snapshot's own 30-day report (at NOW, four records) neither replaced nor evicted the
    // newer one: the very report the refresh cached is still the one served.
    expect(store.reliability(30, NOW + 2)).toBe(duringMonth);
  });

  it('builds the relay snapshot one range at a time, and it equals the synchronous snapshot', async () => {
    const { store } = await storeWithCalls();
    let pauses = 0;
    const yielded = await store.snapshotAsync(META, NOW, async () => {
      pauses++;
    });
    expect(pauses).toBe(SNAPSHOT_RANGES.length - 1);
    expect(yielded).toEqual(store.snapshot(META, NOW));
    expect(Object.keys(yielded.reports).sort()).toEqual(SNAPSHOT_RANGES.map(String).sort());
  });

  it('is the snapshot of the moment it started, whatever is recorded while it builds', async () => {
    const { store, meta } = await storeWithCalls();
    // A turn is open when the build starts and ends during it: its row changes in place.
    store.recordUserMessage(meta, { id: 'u1', kind: 'user', ts: NOW - 20 * 60_000, text: 'go' }, NOW - 20 * 60_000);
    const atStart = structuredClone(store.snapshot(META, NOW));
    let pauses = 0;
    const yielded = await store.snapshotAsync(META, NOW, async () => {
      if (++pauses > 1) return;
      // Sharing may have been turned off by now: none of this may reach this upload.
      store.recordToolCall('s1', tool('late', NOW - 10 * 60_000), NOW - 10 * 60_000);
      store.recordTurn(meta, { id: 't1', kind: 'turn', ts: NOW - 5 * 60_000, status: 'completed', usage: { inputTokens: 10, outputTokens: 5 }, costUsd: 0.5 }, NOW - 5 * 60_000);
      store.recordUsage({ ...meta, usage: { ...meta.usage, inputTokens: 10, outputTokens: 5, costUsd: 0.5, turns: 1 } }, { ...meta.usage, inputTokens: 10, outputTokens: 5, costUsd: 0.5, turns: 1 }, NOW - 5 * 60_000);
    });
    expect(yielded).toEqual(atStart);
    // The next build sees all of it.
    const next = store.snapshot(META, NOW);
    expect(next.reports['7']!.reliability.coverage.records).toBe(atStart.reports['7']!.reliability.coverage.records + 1);
    expect(next).not.toEqual(atStart);
  });
});
