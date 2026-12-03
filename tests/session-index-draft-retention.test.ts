import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { SessionManager } from '../src/main/session-manager';
import { defaultSettings } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import { deferred, withTimeout } from '../src/main/util/async';
import { activePane } from '../src/renderer/src/panes';
import type { SessionIndexChange, SessionIndexSnapshot } from '../src/shared/ipc';
import { sessionFixture } from './support/performance-fixture';

it.each(['early', 'late'] as const)('preserves the draft and active pane with a %s recovery response during a failed delete', async (timing) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'synthetic-store-'));
  const [a, b] = sessionFixture(50).slice(0, 2).map((row) => ({ ...row, cwd: dir, config: { ...row.config, projectRoot: dir } }));
  const store = new SessionStore(dir);
  const listeners = new Map<string, (change: SessionIndexChange) => void>();
  const published: SessionIndexChange[] = [];
  const delivered: number[] = [];
  const deliver = (change: SessionIndexChange) => {
    const listener = listeners.get('push:sessionIndex');
    if (!listener) throw new Error('SETUP: desktop push listener not installed');
    delivered.push(change.revision);
    listener(structuredClone(change));
  };
  const manager = new SessionManager({
    store, settings: { get: defaultSettings } as never,
    runtime: new Proxy({}, { get() { throw new Error('SETUP: unexpected harness runtime access'); } }) as never,
    analytics: {} as never, getSecret: async () => { throw new Error('SETUP: unexpected secret access'); },
    log() {}, notify() {}, pushEvent() {},
    pushSessionIndex(change) {
      published.push(structuredClone(change));
      // Drop revision 1, and deliver revision 2 only once the rename is held.
      if (published.length > 2) deliver(change);
    },
  });
  const renameEntered = deferred<string>();
  const releaseRename = deferred<void>();
  const recoveryCaptured = deferred<SessionIndexSnapshot>();
  const response = deferred<SessionIndexSnapshot>();
  let captured: SessionIndexSnapshot | undefined;
  let restoreRename: (() => void) | undefined;
  let deletion: Promise<unknown> | undefined;
  let unsubscribe: (() => void) | undefined;
  let reads = 0;
  try {
    await store.load();
    await store.upsert(b);
    await store.upsert(a);
    const indexPath = path.join(dir, 'sessions.json');
    vi.stubGlobal('window', { harness: {
      desktopSessionIndex: true,
      platform: 'win32',
      can: (channel: string) => ['sessions:index', 'sessions:transcript', 'settings:get'].includes(channel),
      on(channel: string, listener: (change: SessionIndexChange) => void) { listeners.set(channel, listener); },
      async invoke(channel: string, req?: { id: string }) {
        if (channel === 'settings:get') return defaultSettings();
        if (channel === 'sessions:transcript') return manager.transcript(req!.id);
        if (channel === 'sessions:index') {
          const snapshot = manager.sessionIndexSnapshot();
          if (++reads === 1) return snapshot;
          if (reads !== 2) throw new Error('SETUP: unexpected extra list read');
          captured = snapshot;
          recoveryCaptured.resolve(snapshot);
          return response.promise;
        }
        throw new Error(`SETUP: unexpected desktop invoke: ${channel}`);
      },
    } });
    vi.resetModules();
    const { configureStore, useStore } = await import('../src/renderer/src/store');
    configureStore({ probeAvailabilityOnBoot: false, openFirstSessionOnBoot: false });
    const state = useStore.getState;
    const readUi = () => ({
      rows: state().sessions.map(({ id }) => id),
      activeId: state().activeId,
      activePaneSession: activePane(state().layout).sessionId,
      draft: state().drafts[a.id] ?? null,
    });
    const draft = 'synthetic unsent A draft';
    const intact = { rows: [a.id, b.id], activeId: a.id, activePaneSession: a.id, draft };
    await state().boot();
    expect({ booted: state().booted, bootError: state().bootError, reads }, 'SETUP: initial desktop boot').toEqual({ booted: true, bootError: null, reads: 1 });
    await state().setActive(a.id);
    state().setDraft(a.id, draft);
    const before = readUi();
    expect(before, 'SETUP: A is open and has an unsent draft').toEqual(intact);

    await manager.patch(b.id, { title: 'Synthetic N+1 (dropped)' });
    await manager.patch(b.id, { title: 'Synthetic N+2 (delayed)' });
    expect(published.map(({ revision, removed }) => ({ revision, removed })), 'SETUP: two real control-row publications').toEqual([
      { revision: 1, removed: [] }, { revision: 2, removed: [] },
    ]);
    const diskBefore = await fs.readFile(indexPath, 'utf8');
    expect(JSON.parse(diskBefore).map(({ id }: { id: string }) => id)).toEqual([a.id, b.id]);
    const fault = Object.assign(new Error('synthetic held sessions.json rename failed'), { code: 'ENOSPC' });
    const realRename = fs.rename.bind(fs);
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === indexPath && !captured && String(from).startsWith(`${indexPath}.`) && String(from).endsWith('.tmp')) {
        renameEntered.resolve(String(from));
        await releaseRename.promise;
        throw fault;
      }
      return realRename(from, to);
    });
    restoreRename = () => renameSpy.mockRestore();
    deletion = manager.delete(a.id).then(() => undefined, (error: unknown) => error);
    const staged = await withTimeout(Promise.race([
      renameEntered.promise,
      deletion.then((result) => { throw new Error(`SETUP: delete settled before held rename: ${String(result)}`); }),
    ]), 4000, 'SETUP: waiting for held rename');
    expect(await fs.readFile(indexPath, 'utf8'), 'SETUP: committed index unchanged while rename held').toBe(diskBefore);
    expect(JSON.parse(await fs.readFile(staged, 'utf8')).map(({ id }: { id: string }) => id)).toEqual([b.id]);
    deliver(published[1]);
    const snapshot = await withTimeout(recoveryCaptured.promise, 4000, 'waiting for gap recovery read');
    expect(snapshot.revision).toBe(2);
    const transitions: ReturnType<typeof readUi>[] = [];
    const recoveryApplied = deferred<void>();
    const editApplied = deferred<void>();
    unsubscribe = useStore.subscribe((next, prev) => {
      if (next.sessions === prev.sessions) return;
      const ui = readUi();
      transitions.push(ui);
      const title = next.sessions.find(({ id }) => id === b.id)?.title;
      if (title === 'Synthetic N+2 (delayed)') recoveryApplied.resolve();
      if (title === 'Synthetic edit after rejection') editApplied.resolve();
    });
    if (timing === 'early') {
      response.resolve(snapshot);
      await withTimeout(recoveryApplied.promise, 4000, 'applying recovery while rename is held');
    }
    releaseRename.resolve();
    expect(await deletion).toBe(fault);
    expect(await fs.readFile(indexPath, 'utf8')).toBe(diskBefore);
    expect(store.get(a.id)).toBe(a);
    await manager.patch(b.id, { title: 'Synthetic edit after rejection' });
    if (timing === 'late') {
      expect(readUi()).toEqual(intact);
      response.resolve(snapshot);
    }
    await withTimeout(editApplied.promise, 4000, 'applying the edit after gap recovery');
    expect(readUi(), 'PRODUCT_ASSERTION: after failed delete, restored row must retain A draft and active pane').toStrictEqual(intact);
    expect(transitions.length).toBeGreaterThanOrEqual(2);
    for (const ui of transitions) expect(ui).toEqual(intact);
    expect(snapshot.rows.map(({ session }) => session.id)).toEqual(intact.rows);
    expect(delivered).toEqual([2, 3]);
    expect(published.slice(2)).toMatchObject([{ removed: [], rows: [{ session: { id: b.id } }] }]);
    expect(reads).toBe(2);
  } finally {
    releaseRename.resolve();
    if (captured) response.resolve(captured);
    await deletion;
    unsubscribe?.();
    restoreRename?.();
    vi.unstubAllGlobals();
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 12_000);
