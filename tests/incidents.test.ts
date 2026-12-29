import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { incidents, Incidents, incidentWriter } from '../src/main/incidents';
import { watchEventLoop } from '../src/main/diag';
import { AnalyticsSync } from '../src/main/remote/analytics-sync';

it('attributes the worst delayed tick only to work in its interval', () => {
  vi.useFakeTimers();
  const watch = watchEventLoop(vi.fn());
  try {
    incidents.handler('app:diag', Date.now() - 2000, true);
    vi.advanceTimersByTime(250);
    const start = Date.now();
    vi.setSystemTime(start + 1250);
    incidents.handler('fs:readImageExternal', start, true);
    incidents.handler('fs:readExternal', start - 500, false);
    vi.advanceTimersByTime(250);
    vi.setSystemTime(Date.now() + 1000);
    vi.advanceTimersByTime(250);
    expect(JSON.parse(incidents.take('1.0', start) ?? '')).toMatchObject({
      version: '1.0', counts: { stall: { count: 2, maxMs: 1250 } },
      worst: {
        lagMs: 1250,
        sync: { channel: 'fs:readImageExternal', start, ms: 1250 },
        elapsed: { channel: 'fs:readExternal', start: start - 500, ms: 1750 }
      }
    });
  } finally {
    watch.stop();
    vi.useRealTimers();
  }
});

it('preserves private-safe summaries across a writer restart without carrying counters forward', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'incident-restart-'));
  try {
    const file = join(dir, 'incidents.jsonl');
    const before = new Incidents();
    const drain = incidentWriter(dir, '1.0', before);
    before.resize(4500, 100, { transcriptRows: 98, unknown: 2, 'private-canary': 1 });
    before.hit('imageMissing', 20);
    await drain(true);
    const original = await readFile(file, 'utf8');
    expect(original).not.toContain('private-canary');
    expect(JSON.parse(original)).toMatchObject({
      version: '1.0', observers: { transcriptRows: 98, unknown: 2 },
      counts: { resize: { count: 100, maxMs: 4500 }, imageMissing: { count: 1 } }
    });

    const after = new Incidents();
    const reopened = incidentWriter(dir, '1.1', after);
    await reopened();
    expect(await readFile(file, 'utf8')).toBe(original);
    after.hit('imageMissing', 3);
    await reopened(true);
    const history = await readFile(file, 'utf8');
    expect(history.startsWith(original)).toBe(true);
    const appended = JSON.parse(history.slice(original.length));
    expect(appended).toMatchObject({ version: '1.1', counts: { imageMissing: { count: 1, maxMs: 3 } } });
    expect(appended.counts.resize).toBeUndefined();
    expect(appended.observers).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps a constant size summary, rotates across restarts and does no idle writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'incidents-'));
  try {
    const source = new Incidents();
    await incidentWriter(dir, '1', source)();
    expect(await readdir(dir)).toEqual([]);
    for (let i = 0; i < 100_000; i++) source.hit('imageMissing', i);
    const line = source.take('1', 0) ?? '';
    expect(line.length).toBeLessThan(200);
    expect(JSON.parse(line).counts.imageMissing.count).toBe(100_000);
    for (let i = 0; i < 12; i++) {
      source.hit('resize');
      await incidentWriter(dir, String(i), source, 200)();
    }
    expect(await readdir(dir)).toHaveLength(8);
    expect(JSON.parse(await readFile(join(dir, 'incidents.jsonl.7'), 'utf8')).version).toBe('4');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('drains another burst behind an in-flight write without queuing periodic writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'drain-'));
  try {
    const source = new Incidents();
    const flush = incidentWriter(dir, '1', source);
    source.hit('resize');
    const pending = flush();
    source.hit('imageMissing');
    await flush();
    await flush(true);
    await pending;
    const lines = (await readFile(join(dir, 'incidents.jsonl'), 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('imageMissing');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('recovers after a failed write without replaying dropped data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'recover-'));
  try {
    const dir = join(root, 'logs');
    const source = new Incidents();
    const flush = incidentWriter(dir, '1', source);
    source.hit('resize');
    await flush();
    await mkdir(dir);
    source.hit('imageMissing');
    await flush();
    const { counts } = JSON.parse(await readFile(join(dir, 'incidents.jsonl'), 'utf8'));
    expect(counts).toMatchObject({ lostWindows: { count: 1 }, imageMissing: { count: 1 } });
    expect(counts.resize).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('attributes a snapshot failure after a successful manifest read', async () => {
  const sync = new AnalyticsSync({
    sharing: () => true, log: vi.fn(), request: async () => Response.json({ manifest: null }),
    snapshot: async () => { throw new Error('private-snapshot'); }
  });
  await expect(sync.sync()).resolves.toBe('failed');
  const line = incidents.take('1', 0) ?? '';
  expect(line).not.toContain('private-snapshot');
  expect(JSON.parse(line).counts.syncSnapshot.count).toBe(1);
});

it('records sync stage without logging request errors', async () => {
  const log = vi.fn();
  const sync = new AnalyticsSync({ sharing: () => true, log, snapshot: vi.fn(), request: async () => { throw new Error('private-secret'); } });
  await expect(sync.sync()).resolves.toBe('failed');
  expect(log).not.toHaveBeenCalled();
  const line = incidents.take('1', 0) ?? '';
  expect(line).not.toContain('private-secret');
  expect(JSON.parse(line).counts.syncManifest.count).toBe(1);
});
