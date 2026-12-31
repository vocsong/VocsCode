/** What the app does when it is asked to quit: the order of the steps, their time limits and the last step before the exit. */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installQuitHandlers } from '../src/main/boot/shutdown';

type Deps = Parameters<typeof installQuitHandlers>[0];
const never = () => new Promise<never>(() => undefined);

function setup(over: Partial<Deps> = {}) {
  const steps: string[] = [];
  const at0 = Date.now();
  const step = (name: string) => () => { steps.push(`${name}@${Date.now() - at0}`); };
  const done = (name: string) => async () => { step(name)(); };
  const app = Object.assign(new EventEmitter(), { quit: step('quit'), exit: step('exit') });
  let quitting = false;
  const log = vi.fn();
  const deps = {
    app: app as unknown as Deps['app'], log,
    guard: { letGo: step('letGo') }, holdClose: () => false,
    isQuitting: () => quitting, beginQuit: () => { quitting = true; },
    harnessUpdateScheduler: { stop: step('harness updates') }, disposeRoutineIpc: step('routine ipc'),
    incidentTimer: setInterval(() => undefined, 60_000), flushIncidents: async (final) => { step(`incidents ${final}`)(); },
    botService: { close: done('bots'), updateHeld: done('local update') }, routines: { stop: done('routines') },
    localControl: { shutdown: step('services') }, keepAwake: { quit: () => undefined }, updater: null, analyticsSync: null, remoteHost: null,
    sessions: { list: () => [], stopAll: done('sessions'), flushPendingPersists: async () => undefined },
    analytics: { flush: async () => undefined }, terminals: null, search: null, memoryGateway: null, graphScheduler: { close: () => undefined },
    graphify: { cancel: () => undefined }, passiveLearning: null, memoryStore: { close: () => undefined }, sqliteWorker: { close: done('sqlite') },
    knowledgeUsage: { close: () => undefined }, registry: { shutdown: async () => undefined }, sharedGitnexus: { stop: () => undefined },
    processes: { close: () => undefined }, worktreeLifecycle: null, diagnostics: { close: done('diagnostics') },
    ...over
  } satisfies Deps;
  installQuitHandlers(deps);
  const quit = () => {
    const event = { preventDefault: vi.fn() };
    app.emit('before-quit', event);
    return event.preventDefault;
  };
  return { app, steps, log, quit, isQuitting: () => quitting };
}

describe('quitting', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('drains bots and routines, stops the services, writes incidents, runs the held local update and then exits', async () => {
    const { steps, quit } = setup();
    expect(quit()).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(steps.map((s) => s.split('@')[0])).toEqual([
      'harness updates', 'routine ipc', 'bots', 'routines', 'services', 'sessions', 'sqlite', 'diagnostics', 'incidents true', 'local update', 'exit'
    ]);
    expect(quit(), 'a second quit neither waits nor starts over').not.toHaveBeenCalled();
  });

  it('gives each step that hangs its own time limit and still exits', async () => {
    const { steps, log, quit } = setup({
      botService: { close: never, updateHeld: never }, routines: { stop: never }, flushIncidents: never,
      sessions: { list: () => [], stopAll: never, flushPendingPersists: never }, diagnostics: { close: never }
    });
    quit();
    await vi.advanceTimersByTimeAsync(60_000);
    // Bots and routines 3 s side by side, services 4 s, diagnostics 1 s, incidents 1 s, local update 15 s.
    expect(steps.filter((s) => /^(services|exit)/.test(s))).toEqual(['services@3000', 'exit@24000']);
    expect(log.mock.calls.filter(([level]) => level === 'warn')).toHaveLength(5);
  });

  it('stays open while the close question is up', async () => {
    const { steps, quit, isQuitting } = setup({ holdClose: () => true });
    expect(quit()).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(steps).toEqual([]);
    expect(isQuitting()).toBe(false);
  });

  it('quits with its last window, except on macOS', () => {
    const { app, steps } = setup();
    app.emit('window-all-closed');
    expect(steps.map((s) => s.split('@')[0])).toEqual(process.platform === 'darwin' ? [] : ['letGo', 'quit']);
  });
});
