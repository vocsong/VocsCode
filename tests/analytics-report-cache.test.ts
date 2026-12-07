/**
 * The execution-log reports are the analytics store's most expensive reads: a large log takes
 * hundreds of milliseconds per range on the main process. These pin how often they are rebuilt and
 * that the relay snapshot, built one range at a time, is the same snapshot as the synchronous one.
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
const META = { appVersion: '0.0.0-test', platform: 'test x64' };
const log = () => undefined;

function session(id: string): SessionMeta {
  return {
    id,
    title: `Session ${id}`,
    createdAt: NOW - 40 * 24 * HOUR,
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

async function storeWithCalls(): Promise<AnalyticsStore> {
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'vocs-analytics-cache-'));
  dirs.push(dir);
  const store = new AnalyticsStore(dir, { log });
  await store.load([session('s1')]);
  // Calls 1 h, 10 d and 40 d old, so the 7, 30 and all-time ranges each see a different count.
  store.recordToolCall('s1', tool('a', NOW - HOUR), NOW - HOUR);
  store.recordToolCall('s1', tool('b', NOW - 10 * 24 * HOUR, { status: 'error', output: 'Command exited with code 1' }), NOW - 10 * 24 * HOUR);
  store.recordToolCall('s1', tool('c', NOW - 40 * 24 * HOUR), NOW - 40 * 24 * HOUR);
  return store;
}

describe('analytics report cache', () => {
  it('keeps every range until the log changes, so switching ranges does not rebuild a report', async () => {
    const store = await storeWithCalls();
    const week = store.reliability(7, NOW);
    const weekOutput = store.codeOutput(7, NOW);
    const all = store.reliability(0, NOW);
    expect(week.coverage.records).toBe(1);
    expect(all.coverage.records).toBe(3);
    // Asking for another range in between used to evict the first one.
    expect(store.reliability(7, NOW)).toBe(week);
    expect(store.codeOutput(30, NOW)).not.toBe(weekOutput);
    expect(store.codeOutput(7, NOW)).toBe(weekOutput);
    expect(store.summary(7, NOW).reliability).toBe(week);

    // A new record is a new log version: every range is rebuilt and sees it.
    store.recordToolCall('s1', tool('d', NOW - 2 * HOUR), NOW - 2 * HOUR);
    const weekAfter = store.reliability(7, NOW);
    expect(weekAfter).not.toBe(week);
    expect(weekAfter.coverage.records).toBe(2);
    expect(store.reliability(0, NOW).coverage.records).toBe(4);
  });

  it('builds the relay snapshot one range at a time, and it equals the synchronous snapshot', async () => {
    const store = await storeWithCalls();
    let pauses = 0;
    const yielded = await store.snapshotAsync(META, NOW, async () => {
      pauses++;
    });
    expect(pauses).toBe(SNAPSHOT_RANGES.length);
    expect(yielded).toEqual(store.snapshot(META, NOW));
    expect(Object.keys(yielded.reports).sort()).toEqual(SNAPSHOT_RANGES.map(String).sort());
  });

  it('starts the yielded snapshot over when a record lands mid-build, so every range sees the same log', async () => {
    const store = await storeWithCalls();
    let pauses = 0;
    const yielded = await store.snapshotAsync(META, NOW, async () => {
      // A tool call finishes while the first range is being summarised.
      if (++pauses === 1) store.recordToolCall('s1', tool('late', NOW - 30 * 60_000), NOW - 30 * 60_000);
    });
    expect(pauses).toBe(SNAPSHOT_RANGES.length * 2);
    for (const range of SNAPSHOT_RANGES) expect(yielded.reports[String(range)]!.reliability.coverage.records).toBe(range === 7 ? 2 : range === 30 ? 3 : 4);
    expect(yielded).toEqual(store.snapshot(META, NOW));
  });

  it('falls back to the synchronous build when the log keeps changing', async () => {
    const store = await storeWithCalls();
    let n = 0;
    const yielded = await store.snapshotAsync(META, NOW, async () => {
      store.recordToolCall('s1', tool(`busy-${n}`, NOW - HOUR + n), NOW - HOUR + n);
      n++;
    });
    // Two yielded attempts, then one consistent synchronous build over everything recorded.
    expect(n).toBe(SNAPSHOT_RANGES.length * 2);
    expect(yielded).toEqual(store.snapshot(META, NOW));
    expect(yielded.reports['0']!.reliability.coverage.records).toBe(3 + n);
  });
});
