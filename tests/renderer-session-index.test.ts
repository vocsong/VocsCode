import { afterEach, expect, it, vi } from 'vitest';
import { deferred } from '../src/main/util/async';
import type { SessionIndexChange, SessionIndexSnapshot } from '../src/shared/ipc';
import { sessionFixture } from './support/performance-fixture';

afterEach(() => vi.unstubAllGlobals());

it('retains unrelated row identity through hydration, revisions and full recovery', async () => {
  vi.resetModules();
  const [a, b, c] = sessionFixture(50).slice(0, 3).map((s) => ({ ...s, archived: false }));
  const rows = [a, b, c].map((session, i) => ({ session, order: 3 - i }));
  const initial = deferred<SessionIndexSnapshot>();
  const recovery = deferred<SessionIndexSnapshot>();
  const listeners = new Map<string, (payload: never) => void>();
  const invoke = vi.fn(async (channel: string) => {
    if (channel === 'sessions:index') {
      return invoke.mock.calls.filter(([ch]) => ch === channel).length === 1 ? initial.promise : recovery.promise;
    }
    if (channel === 'settings:get') return {};
    if (channel === 'sessions:list') return (await initial.promise).rows.map((r) => r.session);
    if (channel === 'desktop:setFocus') return null;
    return [];
  });
  vi.stubGlobal('window', { harness: { desktopSessionIndex: true, platform: 'win32', invoke, on: (ch: string, cb: (payload: never) => void) => listeners.set(ch, cb) } });
  const { configureStore, useStore } = await import('../src/renderer/src/store');
  configureStore({ probeAvailabilityOnBoot: false, openFirstSessionOnBoot: false });
  const desktop = () => listeners.has('push:sessionIndex');
  const publish = (change: SessionIndexChange, snapshot: SessionIndexSnapshot) => {
    const channel = desktop() ? 'push:sessionIndex' : 'push:sessionsChanged';
    const message = desktop() ? change : snapshot.rows.map((r) => r.session);
    listeners.get(channel)?.(structuredClone(message) as never);
  };
  const list = () => useStore.getState().sessions;
  const booting = useStore.getState().boot();
  const renamed = { ...rows[0], session: { ...a, title: 'synthetic renamed' } };
  publish({ revision: 1, rows: [renamed], removed: [] }, { revision: 1, rows: [renamed, ...rows.slice(1)] });
  initial.resolve(structuredClone({ revision: 0, rows }));
  await booting;
  const unchanged = list()[1];
  const running = { ...renamed, session: { ...renamed.session, status: 'running' as const } };
  publish({ revision: 2, rows: [running], removed: [] }, { revision: 2, rows: [running, ...rows.slice(1)] });
  expect(list()[1], 'unrelated row identity').toBe(unchanged);
  expect(list()[0]).toMatchObject({ title: renamed.session.title, status: 'running' });
  await useStore.getState().setActive(a.id);
  const archived = { ...running, session: { ...running.session, archived: true } };
  // Revision 3 is lost. The full read must not erase selection state or recreate B's row.
  publish({ revision: 4, rows: [archived], removed: [] }, { revision: 4, rows: [archived, ...rows.slice(1)] });
  recovery.resolve(structuredClone({ revision: 4, rows: [archived, ...rows.slice(1)] }));
  await vi.waitFor(() => expect(list()[0].archived).toBe(true));
  expect(list()[1]).toBe(unchanged);
  expect(useStore.getState().activeId).not.toBe(a.id);
  expect(list().map((s) => s.id)).toEqual([a.id, b.id, c.id]);
  publish({ revision: 5, rows: [], removed: [a.id, c.id] }, { revision: 5, rows: [rows[1]] });
  expect(list()).toEqual([unchanged]);
  expect(list()[0]).toBe(unchanged);
  expect(useStore.getState().activeId).toBe(b.id);
});
