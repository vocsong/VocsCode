import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { pushToRenderer } from '../src/main/ipc';
import { createSharedPush, ordinarySessions } from '../src/main/managed-content';
import type { SessionMeta } from '../src/shared/types';
import { sessionFixture } from './support/performance-fixture';

vi.mock('electron', () => ({ app: {}, BrowserWindow: {}, dialog: {}, ipcMain: {}, shell: {} }));

const channel = 'push:sessionsChanged';

async function windowFixture(rows: SessionMeta[]) {
  const messages: unknown[] = [];
  const listeners = new Map<string, (data: unknown) => void>();
  const invoke = vi.fn(async (name: string) => name === 'sessions:list' ? structuredClone(ordinarySessions(rows)) : {});
  vi.stubGlobal('window', { harness: {
    invoke, can: () => false, on: (name: string, listener: (data: unknown) => void) => listeners.set(name, listener)
  } });
  vi.resetModules();
  const { configureStore, useStore } = await import('../src/renderer/src/store');
  configureStore({ openFirstSessionOnBoot: false, probeAvailabilityOnBoot: false });
  await useStore.getState().boot();
  expect(useStore.getState().booted).toBe(true);
  const contents = Object.assign(new EventEmitter(), {
    isLoadingMainFrame: () => false,
    send: (name: string, data: unknown) => {
      const wire = structuredClone(data);
      messages.push(wire);
      listeners.get(name)?.(wire);
    }
  });
  const win = { isDestroyed: () => false, webContents: contents } as unknown as BrowserWindow;
  const push = createSharedPush((id) => rows.find((s) => s.id === id), (name, data) => pushToRenderer(win, name, data));
  return { contents, messages, invoke, useStore, publish: () => push(channel, rows) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it('sends only the changed session across Electron after warming a large archive', async () => {
  const rows = sessionFixture(500);
  for (const row of rows.slice(1)) {
    row.archived = true;
    row.harnessCommandList = [{ name: 'history', description: `archived catalog ${row.id}` }];
  }
  const { messages, publish, useStore } = await windowFixture(rows);
  publish();
  const initial = useStore.getState().sessions;
  expect(initial).toEqual(rows);
  messages.length = 0;
  const live = rows[0]!;
  for (let i = 1; i <= 12; i++) {
    live.usage.outputTokens = i;
    publish();
    expect(useStore.getState().sessions[0]?.usage.outputTokens).toBe(i);
  }
  expect(initial[0]?.usage.outputTokens).toBe(0);
  expect(useStore.getState().sessions[1]).toBe(initial[1]);
  const sent = JSON.stringify(messages);
  expect(sent.match(/archived catalog/g) ?? []).toHaveLength(0);
  expect(sent.match(/"outputTokens"/g)).toHaveLength(12);
});

it('reconciles order, deletion, command replacements and live fields without publishing managed rows', async () => {
  const rows = sessionFixture(50).slice(0, 3);
  const [a, b, c] = rows as [SessionMeta, SessionMeta, SessionMeta];
  a.harnessCommandList = [{ name: 'check', argumentHint: 'old' }];
  const { messages, publish, useStore } = await windowFixture(rows);
  publish();
  useStore.getState().setDraft(b.id, 'draft to remove');
  a.harnessCommandList = [{ name: 'check', argumentHint: 'new' }];
  publish();
  expect(useStore.getState().sessions[0]).toEqual(a);
  a.pullRequest = { url: 'https://github.com/example/project/pull/1', number: 1, checks: 'passed', merge: 'ready' };
  rows.splice(0, 3, c, a, { ...b, id: 'managed_hidden' }, { ...b, id: 'added' });
  publish();
  expect(useStore.getState().sessions).toEqual([c, a, rows[3]]);
  expect(useStore.getState().drafts[b.id]).toBeUndefined();
  expect(JSON.stringify(messages)).not.toContain('managed_hidden');
  rows.reverse();
  delete a.pullRequest;
  publish();
  expect(useStore.getState().sessions).toEqual([rows[0], a, c]);
});

it('recovers a missed update and never applies an old recovery over a reloaded window', async () => {
  const rows = sessionFixture(50);
  const { messages, publish, contents, invoke, useStore } = await windowFixture(rows);
  publish();
  const send = vi.spyOn(contents, 'send');
  send.mockImplementationOnce(() => undefined);
  rows[0]!.title = 'missed';
  publish();
  rows[1]!.title = 'following';
  publish();
  // More pushes arrive while the recovery snapshot is crossing the bridge.
  rows[0]!.pinned = true;
  publish();
  rows.reverse();
  rows.pop();
  publish();
  rows[1]!.title = 'newest';
  publish();
  await vi.waitFor(() => expect(useStore.getState().sessions).toEqual(rows));
  expect(invoke.mock.calls.filter(([name]) => name === 'sessions:list')).toHaveLength(2);
  const stale = structuredClone(rows);
  let finish!: (rows: SessionMeta[]) => void;
  invoke.mockImplementationOnce(() => new Promise<SessionMeta[]>((resolve) => { finish = resolve; }));
  send.mockImplementationOnce(() => undefined);
  rows[2]!.pinned = true;
  publish();
  publish();
  contents.emit('did-start-loading');
  rows[3]!.title = 'new document';
  publish();
  expect(messages.at(-1)).toEqual(rows);
  finish(stale);
  await Promise.resolve();
  expect(useStore.getState().sessions).toEqual(rows);
});

it('makes newly created sessions selectable even while a missed insertion is recovering', async () => {
  const rows = sessionFixture(50).slice(0, 2);
  const { publish, useStore, contents, invoke } = await windowFixture(rows);
  publish();
  const seed = rows[0]!;
  const syncing = useStore.getState().resync();
  vi.spyOn(contents, 'send').mockImplementationOnce(() => undefined);
  rows.push({ ...seed, id: 'missed' });
  publish();
  const recovery = Promise.withResolvers<SessionMeta[]>();
  invoke.mockImplementationOnce(() => recovery.promise);
  const created = { ...seed, id: 'created' };
  rows.unshift(created);
  publish();
  // The create reply can activate this ID before the recovery round trip completes.
  expect(useStore.getState().sessions[0]).toEqual(created);
  const snapshot = structuredClone(rows);
  const second = { ...seed, id: 'second' };
  rows.unshift(second);
  publish();
  expect(useStore.getState().sessions[0]).toEqual(second);
  await syncing;
  expect(useStore.getState().sessions.slice(0, 2)).toEqual([second, created]);
  recovery.resolve(snapshot);
  await vi.waitFor(() => expect(useStore.getState().sessions).toEqual(rows));
  expect(invoke.mock.calls.filter(([name]) => name === 'sessions:list')).toHaveLength(3);
});

it('keeps the selection and draft when the lost push was the selected session itself', async () => {
  const rows = sessionFixture(50).slice(0, 2);
  const { publish, useStore, contents, invoke } = await windowFixture(rows);
  publish();
  const created = { ...rows[0]!, id: 'created' };
  vi.spyOn(contents, 'send').mockImplementationOnce(() => undefined);
  rows.unshift(created);
  publish();
  // The create reply still selects the ID and loads its transcript.
  invoke.mockResolvedValueOnce([]);
  await useStore.getState().setActive(created.id);
  useStore.getState().setDraft(created.id, 'unfinished');
  const layout = useStore.getState().layout;
  const recovery = Promise.withResolvers<SessionMeta[]>();
  invoke.mockImplementationOnce(() => recovery.promise);
  rows.push({ ...created, id: 'next' });
  publish();
  expect(useStore.getState().activeId).toBe(created.id);
  expect(useStore.getState().drafts[created.id]).toBe('unfinished');
  expect(useStore.getState().loaded[created.id]).toBe(true);
  recovery.resolve(structuredClone(rows));
  await vi.waitFor(() => expect(useStore.getState().sessions).toEqual(rows));
  expect(useStore.getState().layout).toBe(layout);
  expect(useStore.getState().activeId).toBe(created.id);
  expect(useStore.getState().drafts[created.id]).toBe('unfinished');
  expect(useStore.getState().toasts).toHaveLength(0);

  // Once the authoritative order actually drops it, normal cleanup still applies.
  rows.shift();
  publish();
  expect(useStore.getState().activeId).not.toBe(created.id);
  expect(useStore.getState().drafts[created.id]).toBeUndefined();
});

it('does not rewind a push that overtakes boot, or lose the initial list during recovery', async () => {
  const rows = sessionFixture(50);
  const { publish, useStore, invoke } = await windowFixture(rows);
  useStore.getState().reset();
  const booting = useStore.getState().boot();
  rows[0]!.title = 'pushed before boot completed';
  publish();
  await booting;
  rows[1]!.pinned = true;
  publish();
  expect(useStore.getState().sessions).toEqual(rows);

  // A new store may see a delta before its first full push. Show the boot list until recovery lands.
  useStore.getState().reset();
  const initial = structuredClone(rows);
  const nextBoot = useStore.getState().boot();
  const recovery = Promise.withResolvers<SessionMeta[]>();
  invoke.mockImplementationOnce(() => recovery.promise);
  rows.reverse();
  publish();
  await nextBoot;
  expect(useStore.getState().sessions).toEqual(initial);
  recovery.resolve(structuredClone(rows));
  await vi.waitFor(() => expect(useStore.getState().sessions).toEqual(rows));
});

it('keeps a push that overtakes a resync as the base for subsequent changes', async () => {
  const rows = sessionFixture(50);
  const { publish, useStore } = await windowFixture(rows);
  publish();
  const syncing = useStore.getState().resync();
  rows[2]!.title = 'updated while resyncing';
  publish();
  await syncing;
  rows[3]!.archived = true;
  publish();
  expect(useStore.getState().sessions).toEqual(rows);
});
