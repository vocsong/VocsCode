/**
 * Every session push sends every session to the window and re-syncs the search index's metadata
 * tier. On a large profile (about 930 sessions) that was ~10 ms of main-process serialization and
 * ~5 ms of SQLite statements per push, several times a second while agents run. These pin the two
 * savings: identical harness command lists are one shared array (so structured clone writes each
 * once), and a push whose sessions did not change touches no metadata rows.
 */
import os from 'node:os';
import path from 'node:path';
import { serialize } from 'node:v8';
import fsSync, { promises as fs } from 'node:fs';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { reportHarnessCommands } from '../src/main/harness/commands';
import { SearchIndex } from '../src/main/search';
import { SessionStore } from '../src/main/store';
import type { HarnessCommand } from '../src/shared/harness-commands';
import type { SessionMeta } from '../src/shared/types';

const dirs: string[] = [];
const indexes: SearchIndex[] = [];
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  for (const i of indexes) i.close();
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

function tmpDir(): string {
  const d = fsSync.mkdtempSync(path.join(os.tmpdir(), 'vocs-push-cost-'));
  dirs.push(d);
  return d;
}

function meta(id: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title: `Session ${id}`,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    config: { harness: 'claude', permissionMode: 'ask', projectRoot: '/repo' },
    cwd: '/repo',
    status: 'idle',
    harnessRef: {},
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 },
    ...overrides
  } as SessionMeta;
}

const COMMANDS: HarnessCommand[] = Array.from({ length: 60 }, (_, i) => ({ name: `skill-${i}`, description: `Runs the ${i}th project skill with a description long enough to matter`, kind: 'skill' } as HarnessCommand));

describe('harness command lists', () => {
  it('sessions reporting the same commands share one list, so a push serializes it once', () => {
    const sessions = [meta('a'), meta('b'), meta('c', { config: { harness: 'claude', permissionMode: 'ask', projectRoot: '/other' } })];
    for (const s of sessions) {
      // A fresh array per report, as each adapter builds its own.
      reportHarnessCommands({ session: () => s, updateMeta: (patch) => Object.assign(s, patch) }, COMMANDS.map((c) => ({ ...c })));
    }
    expect(sessions[0]!.harnessCommandList).toEqual(COMMANDS);
    expect(sessions[1]!.harnessCommandList).toBe(sessions[0]!.harnessCommandList);
    expect(sessions[2]!.harnessCommandList).toBe(sessions[0]!.harnessCommandList);
    const one = serialize([sessions[0]]).byteLength;
    // Three sessions cost little more than one: the list is written once and referenced after.
    expect(serialize(sessions).byteLength).toBeLessThan(one * 1.5);

    // A different list is its own array; the shared one is untouched.
    const changed = [...COMMANDS.slice(1)];
    reportHarnessCommands({ session: () => sessions[2]!, updateMeta: (patch) => Object.assign(sessions[2]!, patch) }, changed);
    expect(sessions[2]!.harnessCommandList).toEqual(changed);
    expect(sessions[0]!.harnessCommandList).toEqual(COMMANDS);
  });

  it('lists loaded from sessions.json are shared too', async () => {
    const dir = tmpDir();
    await fs.writeFile(path.join(dir, 'sessions.json'), JSON.stringify([meta('a', { harnessCommandList: COMMANDS }), meta('b', { harnessCommandList: COMMANDS }), meta('c')]));
    const store = new SessionStore(dir);
    const [a, b, c] = await store.load();
    expect(a!.harnessCommandList).toEqual(COMMANDS);
    expect(b!.harnessCommandList).toBe(a!.harnessCommandList);
    expect(c!.harnessCommandList).toBeUndefined();
  });
});

describe('session index writes', () => {
  it('serialize the list once instead of deep-copying every session, with the same bytes', async () => {
    const dir = tmpDir();
    const live = { items: [{ id: 'o1', kind: 'tool' }] } as unknown as SessionMeta['ongoing'];
    const list = Array.from({ length: 40 }, (_, i) => meta(`s${i}`, { harnessCommandList: COMMANDS }));
    await fs.writeFile(path.join(dir, 'sessions.json'), JSON.stringify(list));
    const store = new SessionStore(dir);
    await store.load();
    // Live-only fields the index never stores, set the way a running session sets them.
    Object.assign(store.list()[0]!, { ongoing: live, pullRequest: { url: 'https://example.com/pr/1' } });
    store.list()[1]!.title = 'Renamed';
    const clone = vi.spyOn(globalThis, 'structuredClone');
    await store.persist();
    expect(clone).not.toHaveBeenCalled();
    const expected = store.list().map((s) => {
      const { ongoing: _ongoing, pullRequest: _pullRequest, ...rest } = s;
      return rest;
    });
    const written = await fs.readFile(path.join(dir, 'sessions.json'), 'utf8');
    expect(written).toBe(JSON.stringify(expected, null, 2));
    expect(written).not.toContain('example.com/pr/1');
    expect(written).toContain('Renamed');
  });
});

describe('search metadata sync', () => {
  function setup() {
    const dir = tmpDir();
    const store = new SessionStore(dir);
    const index = new SearchIndex(dir, { store, log: () => undefined });
    indexes.push(index);
    return { dir, store, index };
  }

  function rows(dir: string): { sessionId: string; title: string; goal: string; context: string }[] {
    const db = new DatabaseSync(path.join(dir, 'search.db'));
    try {
      return db.prepare('SELECT sessionId, title, goal, context FROM session_meta ORDER BY sessionId').all() as never;
    } finally {
      db.close();
    }
  }

  it('a push whose sessions did not change runs no metadata statements', async () => {
    const { index } = setup();
    await index.init();
    const list = Array.from({ length: 50 }, (_, i) => meta(`s${i}`));
    index.syncMeta(list);
    const run = vi.spyOn(StatementSync.prototype, 'run');
    const all = vi.spyOn(StatementSync.prototype, 'all');
    index.syncMeta(list);
    expect(run).not.toHaveBeenCalled();
    expect(all).not.toHaveBeenCalled();
    // One renamed session is one write.
    list[3] = { ...list[3]!, title: 'Renamed' };
    index.syncMeta(list);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('keeps the table equal to the session list through renames, goals, removals and a restart', async () => {
    const { dir, store, index } = setup();
    await index.init();
    const a = meta('a');
    const b = meta('b', { goal: { objective: 'ship it' } as SessionMeta['goal'], statusLabel: 'Reviewing' });
    index.syncMeta([a, b, meta('c')]);
    index.syncMeta([{ ...a, title: 'Alpha' }, b]);
    index.dropSession('b');
    index.syncMeta([{ ...a, title: 'Alpha' }, b, meta('d', { config: { harness: 'pi', permissionMode: 'ask', projectRoot: '/elsewhere' } })]);
    expect(rows(dir)).toEqual([
      { sessionId: 'a', title: 'Alpha', goal: '', context: '/repo' },
      { sessionId: 'b', title: 'Session b', goal: 'ship it', context: 'Reviewing\n/repo' },
      { sessionId: 'd', title: 'Session d', goal: '', context: '/elsewhere' }
    ]);
    index.close();

    // A session removed while the app was closed is dropped by the next start's first sync.
    const reopened = new SearchIndex(dir, { store, log: () => undefined });
    indexes.push(reopened);
    vi.spyOn(store, 'list').mockReturnValue([{ ...a, title: 'Alpha' }, meta('d', { config: { harness: 'pi', permissionMode: 'ask', projectRoot: '/elsewhere' } })]);
    await reopened.init();
    expect(rows(dir).map((r) => r.sessionId)).toEqual(['a', 'd']);
    reopened.syncMeta([meta('d', { config: { harness: 'pi', permissionMode: 'ask', projectRoot: '/elsewhere' } })]);
    expect(rows(dir).map((r) => r.sessionId)).toEqual(['d']);
  });
});
