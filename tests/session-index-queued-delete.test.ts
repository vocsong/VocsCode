import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { SessionManager } from '../src/main/session-manager';
import { defaultSettings } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import { deferred, withTimeout } from '../src/main/util/async';
import { DesktopSessionIndex } from '../src/renderer/src/store/session-index';
import type { SessionIndexChange } from '../src/shared/ipc';
import type { SessionMeta } from '../src/shared/types';
import { historyFixture, sessionFixture } from './support/performance-fixture';

it('sends no desktop removal when both queued same-ID deletes fail to commit', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'synthetic-store-'));
  const [a, b] = sessionFixture(50).slice(0, 2).map((row) => ({ ...row, cwd: dir, config: { ...row.config, projectRoot: dir } }));
  const history = historyFixture(200).slice(0, 1);
  const store = new SessionStore(dir);
  const changes: SessionIndexChange[] = [];
  const removedByReceiver: string[] = [];
  let rows: SessionMeta[] = [];
  const ids = (list: readonly SessionMeta[]) => list.map(({ id }) => id);
  const desktop = new DesktopSessionIndex(() => rows, (next, removed) => {
    rows = next;
    removedByReceiver.push(...(removed ?? []));
  });
  const manager = new SessionManager({
    store, settings: { get: defaultSettings } as never,
    runtime: new Proxy({}, { get() { throw new Error('SETUP: unexpected harness runtime access'); } }) as never,
    analytics: {} as never, getSecret: async () => { throw new Error('SETUP: unexpected secret access'); },
    log() {}, notify() {}, pushEvent() {},
    pushSessionIndex(change) {
      const payload = structuredClone(change);
      changes.push(payload);
      desktop.change(payload);
    },
  });
  const firstRename = deferred<string>();
  const secondRename = deferred<string>();
  const releaseFirst = deferred<void>();
  const releaseSecond = deferred<void>();
  const secondRemoveQueued = deferred<void>();
  const deletions: Array<Promise<PromiseSettledResult<void>>> = [];
  try {
    await store.load();
    await store.upsert(b);
    await store.importSession(a, history, 'synthetic context');
    const indexPath = path.join(dir, 'sessions.json');
    const diskBefore = await fs.readFile(indexPath, 'utf8');
    const indexRows = (text: string) => ids(JSON.parse(text) as SessionMeta[]);
    const snapshotRead = vi.spyOn(manager, 'sessionIndexSnapshot');
    desktop.snapshot(manager.sessionIndexSnapshot());
    const before = ids(rows);
    expect(before, 'SETUP: initial manager snapshot is applied by the actual desktop receiver').toEqual([a.id, b.id]);
    expect(indexRows(diskBefore), 'SETUP: both rows are present on disk initially').toEqual(before);
    expect(desktop.needsSnapshot, 'SETUP: receiver is caught up at boot').toBe(false);

    const faults = [1, 2].map((n) => Object.assign(new Error(`synthetic index rename ${n} rejected`), { code: 'ENOSPC' }));
    const realRemove = store.remove.bind(store);
    const removeCalls: string[] = [];
    vi.spyOn(store, 'remove').mockImplementation((id, onRestore) => {
      const removal = realRemove(id, onRestore);
      removeCalls.push(id);
      if (removeCalls.length === 2) secondRemoveQueued.resolve();
      return removal;
    });
    const realRename = fs.rename.bind(fs);
    const staged: string[] = [];
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to !== indexPath || !String(from).startsWith(`${indexPath}.`) || !String(from).endsWith('.tmp')) return realRename(from, to);
      staged.push(String(from));
      if (staged.length === 1) {
        firstRename.resolve(String(from));
        await releaseFirst.promise;
        throw faults[0];
      }
      if (staged.length === 2) {
        secondRename.resolve(String(from));
        await releaseSecond.promise;
        throw faults[1];
      }
      throw new Error('SETUP: unexpected additional index rename');
    });
    const deleteTarget = () => manager.delete(a.id).then<PromiseSettledResult<void>, PromiseSettledResult<void>>(
      (value) => ({ status: 'fulfilled', value }), (reason: unknown) => ({ status: 'rejected', reason })
    );
    // Admit both at the manager before any awaited work can hide A. The wrapper only observes
    // admission: the second real store.remove must have returned before the first rename fails.
    deletions.push(deleteTarget(), deleteTarget());
    const [firstStage] = await withTimeout(Promise.all([firstRename.promise, secondRemoveQueued.promise]), 4000,
      'SETUP: first rename held and second real remove already queued');
    expect(removeCalls, 'SETUP: both real removes entered for the same ID').toEqual([a.id, a.id]);
    expect(staged, 'SETUP: second rename cannot start while the first is held').toEqual([firstStage]);
    expect(indexRows(await fs.readFile(firstStage, 'utf8')), 'SETUP: first actual temporary index excludes A').toEqual([b.id]);
    expect(await fs.readFile(indexPath, 'utf8'), 'SETUP: first staged rename has not committed').toBe(diskBefore);
    expect(changes, 'SETUP: no publication before the first rename fails').toEqual([]);

    releaseFirst.resolve();
    const secondStage = await withTimeout(secondRename.promise, 4000, 'SETUP: second actual rename starts after first rejection');
    const first = await withTimeout(Promise.race(deletions), 4000, 'SETUP: original first outcome while second rename remains held');
    const publishedWhileSecondHeld = changes.map(({ revision, removed }) => ({ revision, removed }));
    expect(secondStage, 'SETUP: second attempt uses its own temporary index').not.toBe(firstStage);
    expect(indexRows(await fs.readFile(secondStage, 'utf8')), 'SETUP: second actual temporary index excludes A').toEqual([b.id]);
    expect(await fs.readFile(indexPath, 'utf8'), 'SETUP: second staged rename has not committed').toBe(diskBefore);
    releaseSecond.resolve();
    const second = (await withTimeout(Promise.all(deletions), 4000, 'SETUP: both original outcomes')).find((outcome) => outcome !== first)!;

    expect(first.status, 'SETUP: first delete rejects').toBe('rejected');
    expect(second.status, 'SETUP: second delete rejects').toBe('rejected');
    expect(first.status === 'rejected' && first.reason, 'SETUP: exact first injected write error object').toBe(faults[0]);
    expect(second.status === 'rejected' && second.reason, 'SETUP: exact second injected write error object').toBe(faults[1]);
    expect(staged, 'SETUP: exactly two rename attempts').toHaveLength(2);
    const retainedStore = ids(store.list());
    const retainedDisk = indexRows(await fs.readFile(indexPath, 'utf8'));
    expect(retainedStore, 'SETUP: live store retains both rows after both failures').toEqual(before);
    expect(manager.get(a.id), 'SETUP: manager still has the original row').toBe(a);
    expect(retainedDisk, 'SETUP: durable index retains both rows after both failures').toEqual(before);
    expect(await fs.readFile(indexPath, 'utf8'), 'SETUP: durable index is byte-for-byte unchanged').toBe(diskBefore);
    const restarted = new SessionStore(dir);
    expect(ids(await restarted.load()), 'SETUP: re-opened store still loads both rows').toEqual(before);
    expect(await restarted.readTranscript(a.id), 'SETUP: A transcript is still durable').toEqual(history);
    expect(snapshotRead, 'SETUP: only boot snapshot; no snapshot during either fault').toHaveBeenCalledTimes(1);
    expect(desktop.needsSnapshot, 'SETUP: receiver has no revision gap').toBe(false);

    const observed = { publishedRemovals: changes.flatMap(({ removed }) => removed), removedByReceiver, desktopRows: ids(rows) };
    const expected = { publishedRemovals: [], removedByReceiver: [], desktopRows: before };
    console.log('QUEUED_DELETE_EVIDENCE ' + JSON.stringify({ setup: 'passed', before, removeCalls, renameAttempts: staged.length,
      snapshotReads: snapshotRead.mock.calls.length, originalErrors: faults.map(({ code, message }) => ({ code, message })),
      diskBytesUnchanged: true, transcriptRetained: true, retainedStore, retainedDisk, publishedWhileSecondHeld,
      changes: changes.map(({ revision, rows: changed, removed }) => ({ revision, upserts: changed.map(({ session }) => session.id), removed })), observed, expected }));
    expect(observed, 'PRODUCT_ASSERTION: no removal published or applied when neither delete commits').toStrictEqual(expected);
  } finally {
    releaseFirst.resolve();
    releaseSecond.resolve();
    await Promise.all(deletions);
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 16_000);
