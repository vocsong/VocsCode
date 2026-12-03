import { createHash } from 'node:crypto';
import { promises as fs, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionStore } from '../src/main/store';
import { SettingsStore } from '../src/main/settings';
import { SessionManager, type SessionManagerDeps } from '../src/main/session-manager';
import { SearchIndex } from '../src/main/search';
import { DesktopSessionIndex } from '../src/renderer/src/store/session-index';
import type { SessionIndexChange } from '../src/shared/ipc';
import { emptyUsage } from '../src/main/models/static-models';
import type { ParsedChatImport } from '../src/main/chat-import';
import type { SessionMeta } from '../src/shared/types';
import { injectDiskFull } from './support/disk-full';
import { deferred, withTimeout } from '../src/main/util/async';

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function setup(pushSessionIndex?: (change: SessionIndexChange) => void) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-chat-import-'));
  dirs.push(dir);
  const store = new SessionStore(dir);
  await store.load();
  const settings = new SettingsStore(dir);
  await settings.load();
  const pushSessions = vi.fn();
  const deps = {
    store, settings, pushSessions, pushSessionIndex, pushEvent: vi.fn(), notify: vi.fn(), log: vi.fn(),
    runtime: {}, analytics: { touchSession: vi.fn(), recordUserInputs: vi.fn(), flush: async () => undefined }, getSecret: async () => undefined
  } as unknown as SessionManagerDeps;
  return { dir, store, settings, manager: new SessionManager(deps), pushSessions };
}

function chat(projectRoot: string, source: 'claude' | 'codex' = 'claude', sourceSessionId = 'external-id'): ParsedChatImport {
  return {
    candidate: { id: `${source}_${sourceSessionId}`, source, sourceSessionId, title: 'Imported question', projectRoot, createdAt: 1000, updatedAt: 2000, messageCount: 2 },
    items: [{ id: 'user', kind: 'user', text: 'Imported question', ts: 1000 }, { id: 'assistant', kind: 'assistant', text: 'Historical answer', ts: 2000 }]
  };
}

it('keeps the desktop and Search session on a failed delete and removes it once on retry', async () => {
  let rows: SessionMeta[] = [];
  const removed: string[] = [];
  let search: SearchIndex | undefined;
  const desktop = new DesktopSessionIndex(() => rows, (next) => { rows = next; });
  const { dir, store, manager } = await setup((change) => {
    removed.push(...change.removed);
    desktop.change(change);
    for (const { session } of change.rows) search?.updateMeta(session);
    for (const id of change.removed) search?.dropMeta(id);
  });
  const input = chat(dir);
  const { imported: [session] } = await manager.importChats([input]);
  const { id } = session;
  const index = search = new SearchIndex(dir, { store, log: vi.fn() });
  await index.init();
  store.hooks.onRemove = (gone) => index.dropSession(gone);
  desktop.snapshot(manager.sessionIndexSnapshot());
  const titleHits = () => index.search({ q: 'Imported', filters: { category: 'title' } }).results.map((hit) => hit.sessionId);
  const transcriptHits = () => index.search({ q: 'Historical', filters: { category: 'transcript' } }).results.map((hit) => hit.sessionId);
  try {
    await vi.waitFor(() => expect(transcriptHits()).toEqual([id]));
    expect(titleHits()).toEqual([id]);
    const restore = await injectDiskFull();
    try {
      await expect(manager.delete(id)).rejects.toMatchObject({ code: 'ENOSPC' });
    } finally {
      restore();
    }
    expect(removed, 'failed index deletion must not publish a desktop removal').toEqual([]);
    expect(rows.map((row) => row.id)).toEqual([id]);
    expect(manager.get(id)?.status).toBe('idle');
    expect(titleHits()).toEqual([id]);
    expect(transcriptHits()).toEqual([id]);
    expect(await store.readTranscript(id)).toEqual(input.items);

    await manager.delete(id);
    await manager.delete(id);
    expect(removed).toEqual([id]);
    expect(rows).toEqual([]);
    expect(desktop.needsSnapshot).toBe(false);
    expect(manager.get(id)).toBeUndefined();
    expect(titleHits()).toEqual([]);
    expect(transcriptHits()).toEqual([]);
    await expect(fs.access(store.sessionDir(id))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    index.close();
  }
});

it('converges a desktop recovery snapshot taken during a failed delete without refreshing', async () => {
  let rows: SessionMeta[] = [];
  let passiveRows: SessionMeta[] = [];
  const desktop = new DesktopSessionIndex(() => rows, (next) => { rows = next; });
  const passive = new DesktopSessionIndex(() => passiveRows, (next) => { passiveRows = next; });
  const changes: SessionIndexChange[] = [];
  let search: SearchIndex | undefined;
  const { dir, store, manager } = await setup((change) => {
    changes.push(change);
    desktop.change(structuredClone(change));
    passive.change(structuredClone(change));
    for (const { session } of change.rows) search?.updateMeta(session);
    for (const id of change.removed) search?.dropMeta(id);
  });
  const control = await manager.create({ config: { projectRoot: dir, harness: 'native', permissionMode: 'ask' } });
  const input = chat(dir);
  const { imported: [{ id }] } = await manager.importChats([input]);
  const index = search = new SearchIndex(dir, { store, log: vi.fn() });
  await index.init();
  store.hooks.onRemove = (gone) => index.dropSession(gone);
  const ids = (list: SessionMeta[]) => list.map((row) => row.id);
  const hits = (q: string, category: 'title' | 'transcript') =>
    index.search({ q, filters: { category } }).results.map((hit) => hit.sessionId);
  try {
    await vi.waitFor(() => expect(hits('Historical', 'transcript')).toEqual([id]));
    expect(hits('Imported', 'title')).toEqual([id]);
    const before = manager.sessionIndexSnapshot();
    desktop.snapshot(structuredClone(before));
    passive.snapshot(structuredClone(before));
    const controlRow = rows[1];
    const passiveTarget = passiveRows[0];
    expect(ids(rows)).toEqual([id, control.id]);
    expect(ids(passiveRows)).toEqual([id, control.id]);
    changes.length = 0;
    const indexFile = path.join(dir, 'sessions.json');
    const transcript = path.join(store.sessionDir(id), 'transcript.jsonl');
    const originalDisk = await fs.readFile(indexFile, 'utf8');
    const originalTranscript = await fs.readFile(transcript, 'utf8');
    const originalRow = store.get(id);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const fault = Object.assign(new Error('held sessions.json rename failed'), { code: 'ENOSPC' });
    const rename = fs.rename.bind(fs);
    let staged = '';
    let attempts = 0;
    const failure = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === indexFile && String(from).startsWith(`${indexFile}.`) && String(from).endsWith('.tmp')) {
        staged = String(from);
        attempts++;
        enter();
        await released;
        throw fault;
      }
      return rename(from, to);
    });
    const deletion = manager.delete(id).then(() => undefined, (error: unknown) => error);
    let rollbackLookups = 0;
    let rollbackLists = 0;
    try {
      await Promise.race([entered, deletion.then(() => { throw new Error('delete settled before the held rename'); })]);
      desktop.snapshot(manager.sessionIndexSnapshot());
      expect(ids(rows), 'recovery must retain the uncommitted target').toEqual([id, control.id]);
      expect(rows.find((row) => row.id === control.id)).toBe(controlRow);
      expect(ids(passiveRows)).toEqual([id, control.id]);
      expect(changes).toEqual([]);
      expect(await fs.readFile(indexFile, 'utf8')).toBe(originalDisk);
      expect(ids(JSON.parse(await fs.readFile(staged, 'utf8')) as SessionMeta[])).toEqual([control.id]);
      const lookup = vi.spyOn(store, 'indexRow');
      const list = vi.spyOn(manager, 'list');
      release();
      await deletion;
      rollbackLookups = lookup.mock.calls.length;
      rollbackLists = list.mock.calls.length;
      lookup.mockRestore();
      list.mockRestore();
    } finally {
      release();
      await deletion;
      failure.mockRestore();
    }
    expect(await deletion).toBe(fault);
    expect(attempts).toBe(1);
    expect(changes, 'failed delete needs neither a removal nor a repair publication').toEqual([]);
    expect(rollbackLookups).toBe(0);
    expect(rollbackLists).toBe(0);
    expect(await fs.readFile(indexFile, 'utf8')).toBe(originalDisk);
    expect(await fs.readFile(transcript, 'utf8')).toBe(originalTranscript);
    await expect(fs.stat(staged)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(store.get(id)).toBe(originalRow);
    expect(hits('Imported', 'title')).toEqual([id]);
    expect(hits('Historical', 'transcript')).toEqual([id]);
    expect(ids(passiveRows)).toEqual([id, control.id]);
    expect(passiveRows[0]).toBe(passiveTarget);
    expect(rows.find((row) => row.id === control.id)).toBe(controlRow);
    const afterRollback = ids(rows);

    await manager.patch(control.id, { title: 'Unrelated successful edit' });
    expect(changes.at(-1)).toMatchObject({ rows: [{ session: { id: control.id } }], removed: [] });
    expect(changes.map((change) => change.revision)).toEqual(changes.map((_, i) => before.revision + i + 1));
    expect(rows.find((row) => row.id === control.id)?.title).toBe('Unrelated successful edit');
    expect(desktop.needsSnapshot).toBe(false);
    expect(passive.needsSnapshot).toBe(false);
    expect(ids(rows), 'failed delete must converge after the next contiguous edit without a fresh snapshot').toEqual([id, control.id]);
    expect(afterRollback).toEqual([id, control.id]);

    const editedControl = rows[1];
    await manager.delete(id);
    await manager.delete(id);
    expect(changes.flatMap((change) => change.removed)).toEqual([id]);
    expect(ids(rows)).toEqual([control.id]);
    expect(ids(passiveRows)).toEqual([control.id]);
    expect(rows[0]).toBe(editedControl);
    expect(desktop.needsSnapshot).toBe(false);
    expect(hits('Imported', 'title')).toEqual([]);
    expect(hits('Historical', 'transcript')).toEqual([]);
    expect(ids(JSON.parse(await fs.readFile(indexFile, 'utf8')) as SessionMeta[])).toEqual([control.id]);
    await expect(fs.stat(transcript)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    index.close();
  }
});

it('publishes only committed batch members, preserving order and the write error if notification fails', async () => {
  let rows: SessionMeta[] = [];
  const desktop = new DesktopSessionIndex(() => rows, (next) => { rows = next; });
  const removed: string[] = [];
  const { dir, store, manager } = await setup((change) => {
    desktop.change(change);
    if (change.removed.length) {
      removed.push(...change.removed);
      throw new Error('synthetic notification failure');
    }
  });
  const create = () => manager.create({ config: { projectRoot: dir, harness: 'native', permissionMode: 'ask' } });
  const survivor = await create();
  const target = await create();
  const first = await create();
  const { rows: bootRows, revision } = manager.sessionIndexSnapshot();
  desktop.snapshot({ rows: bootRows, revision });
  const survivorRow = rows.find(({ id }) => id === survivor.id);
  const targetRow = rows.find(({ id }) => id === target.id);
  const held = deferred<void>();
  const release = deferred<void>();
  const prepended = deferred<SessionMeta>();
  const fault = Object.assign(new Error('synthetic batch index failure'), { code: 'ENOSPC' });
  const rename = fs.rename.bind(fs);
  let writes = 0;
  const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (to === path.join(dir, 'sessions.json') && ++writes === 2) {
      held.resolve();
      await release.promise;
      throw fault;
    }
    return rename(from, to);
  });
  const batch = manager.deleteMany([first.id, first.id, target.id]).catch((error: unknown) => error);
  let creation: ReturnType<typeof create> | undefined;
  try {
    await withTimeout(held.promise, 4000, 'holding second batch member');
    expect(removed).toEqual([]);
    const upsert = store.upsert.bind(store);
    vi.spyOn(store, 'upsert').mockImplementation((meta) => {
      const saved = upsert(meta);
      prepended.resolve(meta);
      return saved;
    });
    creation = create();
    const newest = await withTimeout(prepended.promise, 4000, 'prepending during held delete');
    const expected = [newest.id, target.id, survivor.id];
    const recover = () => manager.sessionIndexSnapshot().rows.map(({ session }) => session.id);
    expect(recover()).toEqual(expected);
    expect(manager.get(target.id)).toBeUndefined(); // No change to mutation admission while staged.
    release.resolve();
    expect(await batch).toBe(fault);
    await creation;
    expect(removed).toEqual([first.id]);
    expect(rows.map(({ id }) => id)).toEqual(expected);
    expect(rows[1]).toBe(targetRow);
    expect(rows[2]).toBe(survivorRow);
    expect(recover()).toEqual(expected);
    const reopened = new SessionStore(dir);
    expect((await reopened.load()).map(({ id }) => id)).toEqual(expected);
  } finally {
    release.resolve();
    await Promise.allSettled([batch, creation]);
    spy.mockRestore();
  }
});

describe('chat import persistence', () => {
  it.each(['retry', 'replacement', 'deletion'] as const)('acknowledges committed import through a search coverage fault (%s)', async (scenario) => {
    let rows: SessionMeta[] = [];
    const desktop = new DesktopSessionIndex(() => rows, (next) => { rows = next; });
    const { dir, store, settings, manager } = await setup((change) => desktop.change(change));
    const search = new SearchIndex(dir, { store, log: vi.fn() });
    await search.init();
    const db = new DatabaseSync(path.join(dir, 'search.db'));
    try {
      store.hooks.onRewrite = (id) => {
        // Keep the obsolete stamp looking current, so a retry that skips invalidation cannot pass.
        const stat = statSync(path.join(store.sessionDir(id), 'transcript.jsonl'));
        db.prepare('UPDATE files SET mtime = ?, size = ? WHERE sessionId = ?').run(stat.mtimeMs, stat.size, id);
        search.resyncSession(id);
      };
      store.hooks.onRemove = (id) => search.dropSession(id);
      const control = await manager.create({ config: { projectRoot: dir, harness: 'native', permissionMode: 'ask' } });
      desktop.snapshot(manager.sessionIndexSnapshot());
      const input = chat(path.join(dir, 'imported-project'));
      const id = `import_${createHash('sha256').update('claude\0external-id').digest('hex').slice(0, 32)}`;
      // A disposable stale index entry with a coverage stamp. FAIL retains the
      // attempt counter, so only the first DELETE is faulted on the real SQLite connection.
      db.prepare('INSERT INTO items(sessionId, itemId, kind, ts, text) VALUES (?, ?, ?, ?, ?)').run(id, 'obsolete', 'user', 0, 'Vanishedword');
      db.prepare('INSERT INTO files VALUES (?, 0, 0)').run(id);
      db.exec(`CREATE TABLE stamp_attempts (id TEXT);
        CREATE TRIGGER fail_stamp_once BEFORE DELETE ON files WHEN NOT EXISTS (SELECT 1 FROM stamp_attempts) BEGIN
          INSERT INTO stamp_attempts VALUES (old.sessionId);
          SELECT RAISE(FAIL, 'synthetic coverage stamp fault');
        END;`);
      const outcome = await manager.importChats([input]).catch((error: unknown) => error);
      expect(db.prepare('SELECT id FROM stamp_attempts').all()).toEqual([{ id }]);
      expect(store.get(id)?.title).toBe('Imported question');
      await manager.patch(control.id, { title: 'Unrelated save' });
      expect(rows.map((row) => row.id), 'desktop includes the import committed despite the Search fault').toContain(id);
      expect(desktop.needsSnapshot).toBe(false);
      expect(outcome).toMatchObject({ imported: [{ id }], skipped: 0 });
      expect(settings.get().folders).toContain(input.candidate.projectRoot);
      expect(await manager.importChats([input])).toEqual({ imported: [], skipped: 1 });
      expect(await store.readTranscript(id)).toEqual(input.items);
      expect(await store.readBlob(id, 'fork-context.md')).toContain('Historical answer');
      if (scenario === 'replacement') {
        await store.rewriteTranscript(id, [{ kind: 'user', id: 'latest', text: 'Latestword', ts: 3000 }]);
      } else if (scenario === 'deletion') {
        await manager.delete(id);
      }
      const found = (q: string) => search.search({ q, filters: { category: 'transcript' } }).results.map(({ sessionId }) => sessionId);
      await vi.waitFor(() => {
        expect(found('Vanishedword')).toEqual([]);
        expect(found('Historical')).toEqual(scenario === 'retry' ? [id] : []);
        expect(found('Latestword')).toEqual(scenario === 'replacement' ? [id] : []);
        const items = db.prepare('SELECT itemId FROM items WHERE sessionId = ? ORDER BY itemId').all(id);
        const stamp = db.prepare('SELECT size FROM files WHERE sessionId = ?').get(id);
        if (scenario === 'deletion') {
          expect(items).toEqual([]);
          expect(stamp).toBeUndefined();
          expect(rows.some((row) => row.id === id)).toBe(false);
        } else {
          expect(items.map((item) => item.itemId)).toEqual(scenario === 'replacement' ? ['latest'] : ['assistant', 'user']);
          expect(stamp).toMatchObject({ size: expect.any(Number) });
        }
      }, { timeout: 2_000 });
    } finally {
      search.close();
      db.close();
    }
  });
  it('restores complete transcripts, project folders and provenance after restart without owning the source session', async () => {
    const { dir, store, settings, manager, pushSessions } = await setup();
    const input = chat(path.join(dir, 'original-project'));
    const { imported } = await manager.importChats([input]);
    expect(imported).toHaveLength(1);
    const meta = imported[0]!;
    expect(meta).toMatchObject({ title: 'Imported question', createdAt: 1000, updatedAt: 2000, status: 'idle', importedFrom: { source: 'claude', sessionId: 'external-id' }, config: { permissionMode: 'ask', useWorktree: false }, harnessRef: {}, pendingForkContext: true });
    expect(meta.worktreeBranch).toBeUndefined();
    expect(meta.usage.costUsd).toBe(0);
    expect(meta.usage.turns).toBe(0);
    expect(settings.get().folders).toContain(input.candidate.projectRoot);
    expect(pushSessions).toHaveBeenCalledTimes(1);
    expect(await store.readBlob(meta.id, 'fork-context.md')).toContain('Historical answer');
    const restarted = new SessionStore(dir);
    await restarted.load();
    expect(restarted.get(meta.id)).toEqual({ ...JSON.parse(JSON.stringify(meta)), queued: 0 });
    expect(await restarted.readTranscript(meta.id)).toEqual(input.items);
    expect(await manager.importChats([input])).toEqual({ imported: [], skipped: 1 });
  });

  it('serializes concurrent imports and treats the two providers as separate identities', async () => {
    const { dir, store, manager } = await setup();
    const input = chat(dir);
    const results = await Promise.all([manager.importChats([input, input]), manager.importChats([input])]);
    expect(results.map((result) => result.imported.length)).toEqual([1, 0]);
    expect(results.map((result) => result.skipped)).toEqual([1, 1]);
    await manager.importChats([chat(dir, 'codex')]);
    expect(store.list()).toHaveLength(2);
  });

  it.each([
    { harness: 'claude', source: 'claude', harnessRef: { claudeSessionId: 'external-id' } },
    { harness: 'codex', source: 'codex', harnessRef: { codexThreadId: 'external-id' } },
    { harness: 'codex-exec', source: 'codex', harnessRef: { codexThreadId: 'external-id' } },
  ] as const)('does not clone a provider conversation already represented by a $harness session', async ({ harness, source, harnessRef }) => {
    const { dir, store, settings, manager } = await setup();
    const ordinary: SessionMeta = {
      id: 'ordinary-session', title: 'Existing conversation', createdAt: 1, updatedAt: 2,
      config: { harness, projectRoot: dir, permissionMode: 'ask' }, cwd: dir,
      status: 'idle', harnessRef, usage: { ...emptyUsage(), costUsd: 1.25 }, queued: 0
    };
    await store.upsert(ordinary);
    const previous = [{ id: 'original-user', kind: 'user' as const, ts: 1, text: 'Original Vocs conversation' }];
    await store.rewriteTranscript(ordinary.id, previous);
    expect(await manager.importChats([chat(dir, source)])).toEqual({ imported: [], skipped: 1 });
    expect(store.list()).toEqual([ordinary]);
    expect(await store.readTranscript(ordinary.id)).toEqual(previous);
    expect(await store.readBlob(ordinary.id, 'fork-context.md')).toBeNull();
    expect(settings.get().folders).toContain(dir);
    const restarted = new SessionStore(dir);
    await restarted.load();
    expect(restarted.list()).toHaveLength(1);
    expect(restarted.get(ordinary.id)!.usage.costUsd).toBe(1.25);
  });

  it('does not confuse the same provider identifier across Claude and Codex', async () => {
    const { dir, store, manager } = await setup();
    await store.upsert({ id: 'ordinary-claude', title: 'Claude original', createdAt: 1, updatedAt: 2,
      config: { harness: 'claude', projectRoot: dir, permissionMode: 'ask' }, cwd: dir,
      status: 'idle', harnessRef: { claudeSessionId: 'external-id' }, usage: emptyUsage() });
    expect((await manager.importChats([chat(dir, 'codex')])).imported).toHaveLength(1);
    expect(store.list()).toHaveLength(2);
  });

  it('registers committed project folders even when a later selected chat fails', async () => {
    const { dir, store, settings, manager, pushSessions } = await setup();
    const one = chat(path.join(dir, 'first-project'), 'claude', 'first');
    const two = chat(path.join(dir, 'second-project'), 'claude', 'second');
    const rename = fs.rename.bind(fs);
    let writes = 0;
    const failure = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith('transcript.jsonl') && ++writes === 2) throw Object.assign(new Error('second import failed'), { code: 'ENOSPC' });
      return rename(from, to);
    });
    await expect(manager.importChats([one, two])).rejects.toThrow('second import failed');
    failure.mockRestore();
    expect(store.list()).toHaveLength(1);
    expect(settings.get().folders).toContain(one.candidate.projectRoot);
    expect(settings.get().folders).not.toContain(two.candidate.projectRoot);
    expect(pushSessions).toHaveBeenCalledTimes(1);
    expect(await manager.importChats([one, two])).toMatchObject({ skipped: 1, imported: [expect.objectContaining({ importedFrom: { source: 'claude', sessionId: 'second' } })] });
    expect(store.list()).toHaveLength(2);
    expect(settings.get().folders).toEqual(expect.arrayContaining([one.candidate.projectRoot, two.candidate.projectRoot]));
    const restarted = new SettingsStore(dir);
    await restarted.load();
    expect(restarted.get().folders).toEqual(settings.get().folders);
  });

  it('repairs project registration on a deduplicated retry after a settings write failed', async () => {
    const { dir, store, settings, manager } = await setup();
    const input = chat(path.join(dir, 'unregistered-project'));
    const rename = fs.rename.bind(fs);
    const failure = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith('settings.json')) throw Object.assign(new Error('settings write failed'), { code: 'ENOSPC' });
      return rename(from, to);
    });
    await expect(manager.importChats([input])).rejects.toThrow('settings write failed');
    failure.mockRestore();
    expect(store.list()).toHaveLength(1);
    expect(settings.get().folders).not.toContain(input.candidate.projectRoot);
    expect(await manager.importChats([input])).toEqual({ imported: [], skipped: 1 });
    expect(store.list()).toHaveLength(1);
    expect(settings.get().folders).toContain(input.candidate.projectRoot);
    expect(settings.get().recentProjects).toContain(input.candidate.projectRoot);
    const imported = store.list()[0]!;
    await manager.patch(imported.id, { archived: true });
    const restartedSettings = new SettingsStore(dir);
    await restartedSettings.load();
    expect(restartedSettings.get().folders).toContain(input.candidate.projectRoot);
    const restartedStore = new SessionStore(dir);
    await restartedStore.load();
    expect(restartedStore.list()).toHaveLength(1);
    expect(await restartedStore.readTranscript(imported.id)).toEqual(input.items);
  });

  it('preserves the import error when both a later chat and project registration fail, and repairs on retry', async () => {
    const { dir, store, settings, manager } = await setup();
    const one = chat(path.join(dir, 'first-project'), 'claude', 'first');
    const two = chat(path.join(dir, 'second-project'), 'claude', 'second');
    const rename = fs.rename.bind(fs);
    let writes = 0;
    const failure = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith('transcript.jsonl') && ++writes === 2) throw Object.assign(new Error('original import error'), { code: 'ENOSPC' });
      if (String(to).endsWith('settings.json')) throw Object.assign(new Error('registration error'), { code: 'ENOSPC' });
      return rename(from, to);
    });
    await expect(manager.importChats([one, two])).rejects.toThrow('original import error');
    failure.mockRestore();
    expect(store.list()).toHaveLength(1);
    expect(settings.get().folders).not.toContain(one.candidate.projectRoot);
    expect(await manager.importChats([one])).toEqual({ imported: [], skipped: 1 });
    expect(settings.get().folders).toContain(one.candidate.projectRoot);
    expect(store.list()).toHaveLength(1);
    expect(await store.readTranscript(store.list()[0]!.id)).toEqual(one.items);
  });

  it('does not persist a failed import through a concurrent ordinary session update', async () => {
    const { dir, store, manager, pushSessions } = await setup();
    const ordinary: SessionMeta = {
      id: 'ordinary-session', title: 'Original title', createdAt: 1, updatedAt: 1,
      config: { harness: 'claude', projectRoot: dir, permissionMode: 'ask', useWorktree: false },
      cwd: dir, status: 'idle', harnessRef: {}, usage: emptyUsage(), queued: 0
    };
    await store.upsert(ordinary);
    let signalIndexStarted!: () => void;
    let releaseIndex!: () => void;
    const indexStarted = new Promise<void>((resolve) => { signalIndexStarted = resolve; });
    const indexReleased = new Promise<void>((resolve) => { releaseIndex = resolve; });
    const rename = fs.rename.bind(fs);
    let heldFirstIndexWrite = false;
    const failure = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith('sessions.json') && !heldFirstIndexWrite) {
        heldFirstIndexWrite = true;
        signalIndexStarted();
        await indexReleased;
        throw Object.assign(new Error('injected concurrent index failure'), { code: 'ENOSPC' });
      }
      return rename(from, to);
    });
    const importResult = expect(manager.importChats([chat(dir)])).rejects.toThrow('injected concurrent index failure');
    await indexStarted;
    const updated = { ...ordinary, title: 'Updated during import' };
    const ordinaryWrite = store.upsert(updated);
    releaseIndex();
    await Promise.all([importResult, ordinaryWrite]);
    failure.mockRestore();

    expect(store.list()).toEqual([updated]);
    expect(pushSessions).not.toHaveBeenCalled();
    expect(await fs.readdir(path.join(dir, 'sessions'))).toEqual([]);
    const restarted = new SessionStore(dir);
    expect(await restarted.load()).toEqual([updated]);
    expect((await manager.importChats([chat(dir)])).imported).toHaveLength(1);
    expect(store.list()).toHaveLength(2);
  });

  it.each(['transcript', 'index'] as const)('recovers from a failed %s write without a phantom session or duplicate on retry', async (stage) => {
    const { dir, store, manager, pushSessions } = await setup();
    const rename = fs.rename.bind(fs);
    const failure = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith(stage === 'index' ? 'sessions.json' : 'transcript.jsonl')) throw Object.assign(new Error('injected write failure'), { code: 'ENOSPC' });
      return rename(from, to);
    });
    await expect(manager.importChats([chat(dir)])).rejects.toThrow('injected write failure');
    failure.mockRestore();
    expect(store.list()).toEqual([]);
    expect(pushSessions).not.toHaveBeenCalled();
    expect(await fs.readdir(path.join(dir, 'sessions'))).toEqual([]);
    const restarted = new SessionStore(dir);
    expect(await restarted.load()).toEqual([]);
    expect((await manager.importChats([chat(dir)])).imported).toHaveLength(1);
    expect(store.list()).toHaveLength(1);
  });
});
