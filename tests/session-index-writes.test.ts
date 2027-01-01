/** sessions.json stays small and is written rarely, without losing a session or its `/` commands. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnalyticsStore } from '../src/main/analytics';
import { createAdapter } from '../src/main/harness/registry';
import type { HarnessContext } from '../src/main/harness/types';
import { emptyUsage } from '../src/main/models/static-models';
import type { RuntimeResolver } from '../src/main/runtime';
import { SessionManager } from '../src/main/session-manager';
import { defaultSettings, type SettingsStore } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import type { SessionMeta } from '../src/shared/types';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

let root: string;
const file = (name: string) => path.join(root, name);
const readRows = async () => JSON.parse(await fs.readFile(file('sessions.json'), 'utf8')) as SessionMeta[];

const COMMANDS = [{ name: 'review', description: 'Review a pull request', aliases: ['r'], kind: 'command' as const }, { name: 'deploy', kind: 'skill' as const }];
const commands = () => ({ harnessCommands: ['review', 'r', 'deploy'], harnessCommandList: structuredClone(COMMANDS) });

function meta(id: string, over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id, title: id, createdAt: 1, updatedAt: 1,
    config: { harness: 'pi', permissionMode: 'ask', projectRoot: root },
    cwd: path.join(root, id), status: 'idle', harnessRef: {}, usage: emptyUsage(), queued: 0, ...over
  };
}

async function open(log = vi.fn()): Promise<SessionStore> {
  const store = new SessionStore(root, log);
  await store.load();
  return store;
}

/** Counts finished writes of one file; `fail` makes the next ones fail. */
function watchWrites(name: string) {
  const seen = { count: 0, fail: 0 };
  const rename = fs.rename.bind(fs);
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (String(to) !== file(name)) return rename(from, to);
    if (seen.fail > 0) {
      seen.fail--;
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    }
    await rename(from, to);
    seen.count++;
  });
  return seen;
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-session-index-'));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

describe('command lists in the session index', () => {
  it('loads a file from an older version whole and then stores each list once', async () => {
    const before = [meta('idle', commands()), meta('archived', { ...commands(), archived: true, knowledgeDigest: 'Digest' }), meta('fork', { ...commands(), forkedFrom: 'idle' }), meta('none'), meta('empty', { harnessCommands: [], harnessCommandList: [] })];
    await fs.writeFile(file('sessions.json'), JSON.stringify(before));
    const store = await open();
    expect(store.list()).toEqual(before);
    await store.upsert(store.get('none')!);

    const text = await fs.readFile(file('sessions.json'), 'utf8');
    expect(text).not.toContain('Review a pull request');
    expect((await fs.readFile(file('session-commands.json'), 'utf8')).match(/Review a pull request/g)).toHaveLength(1);
    // What an older version reads: the same list of sessions, short of their commands only.
    expect((JSON.parse(text) as SessionMeta[]).map(({ id, knowledgeDigest, archived }) => ({ id, knowledgeDigest, archived })))
      .toEqual(before.map(({ id, knowledgeDigest, archived }) => ({ id, knowledgeDigest, archived })));

    const again = await open();
    expect(again.list()).toEqual(before);
    expect(again.get('fork')!.harnessCommandList).toBe(again.get('archived')!.harnessCommandList);
  });

  it('prefers what an older version wrote over the references it left behind', async () => {
    const store = await open();
    await store.upsert(meta('reported', commands()));
    await store.upsert(meta('switched', commands()));
    const rows = await readRows();
    Object.assign(rows.find((row) => row.id === 'reported')!, { harnessCommandList: [{ name: 'newer' }] });
    rows.find((row) => row.id === 'switched')!.config.harness = 'claude';
    await fs.writeFile(file('sessions.json'), JSON.stringify(rows));
    const again = await open();
    expect(again.get('reported')!.harnessCommandList).toEqual([{ name: 'newer' }]);
    expect(again.get('switched')!.harnessCommandList).toBeUndefined();
  });

  it('keeps every session when the saved lists are gone or damaged', async () => {
    const store = await open();
    await store.upsert(meta('a', { ...commands(), title: 'Kept' }));
    await fs.writeFile(file('session-commands.json'), '{ half');
    const log = vi.fn();
    const again = await open(log);
    expect(again.list()).toEqual([meta('a', { title: 'Kept' })]);
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('command list(s) are missing'));
  });

  it('rewrites the lists only for a new one, and the index only for a change', async () => {
    const store = await open();
    const lists = watchWrites('session-commands.json');
    await store.upsert(meta('a', commands()));
    await store.upsert(meta('b', commands()));
    expect(lists.count).toBe(1);
    vi.restoreAllMocks();
    const index = watchWrites('sessions.json');
    await store.upsert(store.get('a')!);
    expect(index.count).toBe(0);
    await store.upsert({ ...store.get('a')!, title: 'changed' });
    expect(index.count).toBe(1);
  });

  it('fails the save, and leaves the index alone, when a new list cannot be stored', async () => {
    const store = await open();
    await store.upsert(meta('a'));
    watchWrites('session-commands.json').fail = 1;
    await expect(store.upsert(meta('b', commands()))).rejects.toThrow('disk full');
    expect((await readRows()).map((row) => row.id)).toEqual(['a']);
    await store.upsert(store.get('b')!);
    expect((await open()).get('b')).toEqual(meta('b', commands()));
  });

  it('writes again after a failed write even if the rows are the same', async () => {
    const store = await open();
    await store.upsert(meta('a'));
    watchWrites('sessions.json').fail = 1;
    await expect(store.upsert(meta('a', { title: 'new' }))).rejects.toThrow('disk full');
    await store.upsert(store.get('a')!);
    expect((await readRows())[0]!.title).toBe('new');
  });
});

describe('routine session updates', () => {
  let store: SessionStore;
  let manager: SessionManager;
  let contexts: HarnessContext[];
  const pushSessions = vi.fn();
  const log = vi.fn();
  const usage = (k: number, outputTokens: number) => contexts[k]!.emit({ type: 'usage', totals: { ...emptyUsage(), outputTokens } });

  beforeEach(async () => {
    store = await open();
    contexts = [];
    vi.mocked(createAdapter).mockImplementation((id, ctx) => {
      contexts.push(ctx);
      const done = async () => undefined;
      return { id, busy: true, start: done, send: done, interrupt: done, setModel: done, setEffort: done, setPermissionMode: done, dispose: done };
    });
    manager = new SessionManager({
      store, settings: { get: () => defaultSettings() } as SettingsStore, runtime: undefined as unknown as RuntimeResolver,
      analytics: { recordUserMessage: vi.fn(), recordUsage: vi.fn(), touchSession: vi.fn() } as unknown as AnalyticsStore,
      getSecret: async () => undefined, pushEvent: vi.fn(), pushSessions, notify: vi.fn(), log
    });
    for (let i = 0; i < 8; i++) {
      await store.upsert(meta(`s${i}`));
      await manager.send(`s${i}`, { text: 'go' });
    }
    await manager.flushPendingPersists();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await manager.stopAll();
    await manager.flushPendingPersists();
  });

  it('puts the updates of all busy sessions in one write', async () => {
    const index = watchWrites('sessions.json');
    for (let round = 1; round <= 3; round++) {
      for (let k = 0; k < 8; k++) usage(k, round);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(index.count).toBe(0);
    await vi.waitFor(() => expect(index.count).toBe(1), { timeout: 5000 });
    expect((await readRows()).map((row) => row.usage.outputTokens)).toEqual(Array(8).fill(3));
  });

  it('writes within two seconds however steadily updates arrive', async () => {
    vi.useFakeTimers();
    const upsert = vi.spyOn(store, 'upsert').mockResolvedValue(undefined);
    for (let ms = 0; ms < 1900; ms += 100) {
      usage(0, ms);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(upsert).not.toHaveBeenCalled();
    usage(0, 1);
    await vi.advanceTimersByTimeAsync(100);
    expect(upsert).toHaveBeenCalled();
  });

  it('still saves at once, and reports a failure, for a caller that waits', async () => {
    usage(0, 7);
    await store.upsert(meta('created'));
    const rows = await readRows();
    expect(rows[0]!.id).toBe('created');
    expect(rows.find((row) => row.id === 's0')!.usage.outputTokens).toBe(7);
    watchWrites('sessions.json').fail = 1;
    await expect(store.upsert(meta('unsaved'))).rejects.toThrow('disk full');
  });

  it('logs a routine write that failed and saves the same change with the next one', async () => {
    const index = watchWrites('sessions.json');
    index.fail = 1;
    usage(0, 5);
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('disk full')), { timeout: 5000 });
    usage(1, 6);
    await manager.flushPendingPersists();
    expect((await readRows()).filter((row) => ['s0', 's1'].includes(row.id)).map((row) => row.usage.outputTokens)).toEqual([6, 5]);
  });

  it('saves everything still waiting at shutdown, but not a removed session', async () => {
    usage(0, 11);
    usage(1, 12);
    await store.remove('s1');
    await manager.flushPendingPersists();
    const rows = await readRows();
    expect(rows.find((row) => row.id === 's0')!.usage.outputTokens).toBe(11);
    expect(rows.some((row) => row.id === 's1')).toBe(false);
  });

  it('sends a burst of usage to the window once, and a status at once', async () => {
    vi.useFakeTimers();
    for (let i = 1; i <= 5; i++) usage(0, i);
    expect(pushSessions).not.toHaveBeenCalled();
    contexts[0]!.emit({ type: 'status', status: 'running' });
    expect(pushSessions).toHaveBeenCalledTimes(1);
    usage(0, 6);
    usage(1, 6);
    await vi.advanceTimersByTimeAsync(100);
    expect(pushSessions).toHaveBeenCalledTimes(2);
  });
});
