/** The question before closing on running work: when it is asked, what each answer does, and what is never held up. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloseGuard, closeWork, warnsBeforeClosing, type CloseWorkSources } from '../src/main/close-guard';
import { closeHeldUp, closeList, closeQuestion, closeWaiting, type CloseChoice, type CloseState, type CloseWork } from '../src/shared/closing';
import type { OngoingItem } from '../src/shared/ongoing';
import type { SessionMeta } from '../src/shared/types';

const NOW = 1_800_000_000_000;
const work = (title: string, state: CloseWork['state'] = 'working', kind: CloseWork['kind'] = 'job'): CloseWork => ({ id: title, kind, title, state });

beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

/** `blank`: there is a window, but it shows nothing. */
function setup(first: CloseWork[], { visible = true, blank = false, native = 'keep' }: { visible?: boolean; blank?: boolean; native?: CloseChoice } = {}) {
  const world = { work: first, shown: null as CloseState | null, closes: undefined as boolean | undefined };
  const quit = vi.fn(() => { world.closes = !guard.hold(); });
  const alert = vi.fn();
  const askNatively = vi.fn(async () => native);
  const guard: CloseGuard = new CloseGuard({ work: () => world.work, show: (state) => {
    world.shown = state;
    if (state && visible && !blank) queueMicrotask(() => guard.shown(state.id));
    return visible;
  }, alert, askNatively, quit, log: vi.fn() });
  /** The user presses X. */
  const press = () => guard.hold();
  const answer = (choice: 'keep' | 'wait' | 'close') => guard.answer(world.shown!.id, choice);
  return { world, guard, quit, alert, askNatively, press, answer };
}
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);

describe('close guard', () => {
  it('asks nothing when nothing is running', () => {
    const { press, world } = setup([]);
    expect(press()).toBe(false);
    expect(world.shown).toBeNull();
  });

  it('asks, and stays open when told to', async () => {
    const { press, answer, world, quit, alert } = setup([work('Fix login'), work('Speed up search')]);
    expect(press()).toBe(true);
    expect(world.shown).toMatchObject({ phase: 'asking', work: [{ title: 'Fix login' }, { title: 'Speed up search' }] });
    expect(alert).toHaveBeenCalledWith(true);
    answer('keep');
    expect(world.shown).toBeNull();
    world.work = [];
    await seconds(600);
    expect(quit).not.toHaveBeenCalled();
  });

  it('asks again the next time after it stayed open', () => {
    const { press, answer } = setup([work('Fix login')]);
    press();
    answer('keep');
    expect(press()).toBe(true);
  });

  it('closes at once when told to, whatever runs', () => {
    const { press, answer, world } = setup([work('Fix login')]);
    press();
    answer('close');
    expect(world.closes).toBe(true);
  });

  it('waits for the work, says what is left, and closes once all of it is quiet', async () => {
    const { press, answer, world, quit } = setup([work('Fix login'), work('Speed up search')]);
    press();
    answer('wait');
    expect(world.shown).toMatchObject({ phase: 'waiting' });
    world.work = [work('Speed up search')];
    await seconds(300);
    expect(world.shown?.work).toHaveLength(1);
    world.work = [];
    await seconds(15);
    // Its bot goes on from what the job reported.
    world.work = [work('Desktop Dev', 'working', 'bot')];
    await seconds(60);
    expect(quit).not.toHaveBeenCalled();
    world.work = [];
    await seconds(25);
    expect(quit).toHaveBeenCalledOnce();
    expect(world.closes).toBe(true);
  });

  it('can be told to stay open while it waits', async () => {
    const { press, answer, world, quit } = setup([work('Fix login')]);
    press();
    answer('wait');
    answer('keep');
    expect(world.shown).toBeNull();
    world.work = [];
    await seconds(120);
    expect(quit).not.toHaveBeenCalled();
  });

  it('asks at once when the window is closed again while it waits', () => {
    const { press, answer, world } = setup([work('Fix login')]);
    press();
    answer('wait');
    expect(press()).toBe(true);
    expect(world.shown?.phase).toBe('asking');
  });

  it('says that a job needs the user, and asks again instead of waiting on them for ever', async () => {
    const { press, answer, world, quit, alert } = setup([work('Fix login'), work('Speed up search')]);
    press();
    answer('wait');
    world.work = [work('Fix login', 'needs-you'), work('Speed up search')];
    await seconds(120);
    // The other one is still getting somewhere.
    expect(world.shown).toMatchObject({ phase: 'waiting', work: [{ state: 'needs-you' }, { state: 'working' }] });
    world.work = [work('Fix login', 'needs-you')];
    await seconds(50);
    expect(world.shown?.phase).toBe('waiting');
    await seconds(15);
    expect(world.shown).toMatchObject({ phase: 'asking', again: true, work: [{ state: 'needs-you' }] });
    expect(alert).toHaveBeenLastCalledWith(false);
    expect(quit).not.toHaveBeenCalled();
  });

  it('does not nag about what the user knew when they chose to wait, but does come back to it', async () => {
    const { press, answer, world } = setup([work('Fix login', 'endless')]);
    press();
    answer('wait');
    await seconds(9 * 60);
    expect(world.shown?.phase).toBe('waiting');
    await seconds(65);
    expect(world.shown).toMatchObject({ phase: 'asking', again: true });
  });

  it('keeps the question true while it is open', async () => {
    const { press, world } = setup([work('Fix login'), work('Speed up search')]);
    press();
    world.work = [];
    await seconds(2);
    expect(world.shown).toMatchObject({ phase: 'asking', work: [] });
  });

  it('ignores an answer to an earlier question', () => {
    const { press, guard, world, quit } = setup([work('Fix login')]);
    press();
    const { id } = world.shown!;
    press();
    guard.answer(id, 'close');
    expect(quit).not.toHaveBeenCalled();
  });

  it('never holds up Windows shutting down, or an update, and asks again if that was called off', async () => {
    const { press, guard, world } = setup([work('Fix login')]);
    press();
    guard.letPass(60_000);
    expect(world.shown).toBeNull();
    expect(guard.hold()).toBe(false);
    await seconds(61);
    expect(guard.hold()).toBe(true);
  });

  it('stops waiting when Windows shuts down', async () => {
    const { press, answer, guard, world, quit } = setup([work('Fix login')]);
    press();
    answer('wait');
    guard.letGo();
    expect(world.shown).toBeNull();
    world.work = [];
    await seconds(60);
    expect(quit).not.toHaveBeenCalled();
    expect(guard.hold()).toBe(false);
  });

  it.each([{ blank: true }, { visible: false }])('asks with a system dialog when the window does not show it: %j', async (window) => {
    const { guard, askNatively, world } = setup([work('Fix login')], { ...window, native: 'close' });
    expect(guard.hold()).toBe(true);
    await seconds(4);
    expect(askNatively).toHaveBeenCalledOnce();
    expect(world.closes).toBe(true);
  });

  it('can be told to wait by a system dialog, too', async () => {
    const { guard, world, quit } = setup([work('Fix login')], { visible: false, native: 'wait' });
    guard.hold();
    await seconds(5);
    expect(quit).not.toHaveBeenCalled();
    world.work = [];
    await seconds(25);
    expect(world.closes).toBe(true);
  });

  it('stays open when the system dialog is dismissed or fails', async () => {
    const { guard, askNatively, quit } = setup([work('Fix login')], { visible: false });
    guard.hold();
    await seconds(1);
    askNatively.mockRejectedValueOnce(new Error('no display'));
    expect(guard.hold()).toBe(true);
    await seconds(1);
    expect(askNatively).toHaveBeenCalledTimes(2);
    expect(quit).not.toHaveBeenCalled();
  });

  it('asks only one question at a time', async () => {
    const { guard, askNatively } = setup([work('Fix login')], { visible: false });
    askNatively.mockReturnValue(new Promise(() => undefined));
    guard.hold();
    expect(guard.hold()).toBe(true);
    await seconds(10);
    expect(askNatively).toHaveBeenCalledOnce();
  });
});

describe('automated runs', () => {
  it.each([[{}, true], [{ VOCS_CODE_E2E_UI: '1' }, false], [{ HARNESS_E2E: '1' }, false], [{ VOCS_CODE_AUTOQUIT: '500' }, false], [{ VOCS_CODE_E2E_UI: '1', VOCS_CODE_CLOSE_WARNING: '1' }, true]])('%j warns: %s', (env, warns) => {
    expect(warnsBeforeClosing(env)).toBe(warns);
  });
});

const session = (id: string, over: Partial<SessionMeta> = {}) => ({ id, title: id, status: 'idle', ...over }) as SessionMeta;
const item = (over: Partial<OngoingItem> = {}): OngoingItem => ({ id: 'task:1', kind: 'task', detail: 'local_bash', label: 'npm test', startedAt: NOW - 1000, ...over });
const list = (over: Partial<CloseWorkSources>) => closeWork({ sessions: [], bots: [], jobs: [], isJobWorking: () => false, settled: () => true, ...over }, NOW).map(({ kind, title, state }) => `${kind} ${title} ${state}`);

describe('what closing would stop', () => {
  it('leaves out what is idle, stopped or archived', () => {
    expect(list({ sessions: [session('a'), session('b', { status: 'stopped' }), session('c', { status: 'error' }), session('d', { archived: true, ongoing: [item()] })], jobs: [{ id: 'j', title: 'Quiet', sessionIds: ['a'] }] })).toEqual([]);
  });

  it('counts turns, messages that wait, and work in the background', () => {
    expect(list({ sessions: [session('turn', { status: 'running' }), session('opening', { status: 'starting' }), session('queued', { queued: 1 }), session('background', { ongoing: [item()] }), session('asks', { status: 'awaiting' })] }))
      .toEqual(['session asks needs-you', 'session turn working', 'session opening working', 'session queued working', 'session background working']);
  });

  it('knows what may never end by itself', () => {
    const old = NOW - 10 * 60_000;
    expect(list({ sessions: [session('server', { ongoing: [item({ startedAt: old })] }), session('both', { ongoing: [item({ startedAt: old }), item({ id: 'subagent:1', kind: 'subagent' })] }), session('cron', { ongoing: [item({ detail: 'cron' })] }), session('terminal', { ongoing: [item({ detail: 'terminal', startedAt: old })] })] }))
      .toEqual(['session server endless', 'session cron endless', 'session terminal endless', 'session both working']);
  });

  it('counts a job once, by its own title, and a bot by its name', () => {
    expect(list({
      sessions: [session('s1', { status: 'awaiting', bot: { botId: 'b', role: 'job', jobId: 'j' } }), session('s2', { status: 'running', bot: { botId: 'b', role: 'job', jobId: 'j' } }), session('chat', { status: 'running', bot: { botId: 'b', role: 'chat' } })],
      bots: [{ id: 'b', name: 'Desktop Dev' }], jobs: [{ id: 'j', title: 'Fix login', sessionIds: ['s1', 's2'] }]
    })).toEqual(['job Fix login working', 'bot Desktop Dev working']);
  });

  it('counts a job that is being started, and one that is about to go on', () => {
    expect(list({ sessions: [session('s', { bot: { botId: 'b', role: 'job', jobId: 'next' } })], jobs: [{ id: 'new', title: 'New', sessionIds: [] }, { id: 'next', title: 'Next', sessionIds: ['s'] }], isJobWorking: (id) => id === 'new', settled: () => false }))
      .toEqual(['job New working', 'job Next working']);
  });
});

describe('wording', () => {
  it('says how much is running and what closing does', () => {
    expect(closeQuestion([work('a'), work('b')])).toBe('2 jobs are still working. If you close now, they stop and can continue next time.');
    expect(closeQuestion([work('a', 'working', 'session')])).toBe('1 session is still working. If you close now, it stops and can continue next time.');
    expect(closeQuestion([work('a'), work('b', 'working', 'bot'), work('c', 'working', 'session'), work('d', 'working', 'session')])).toContain('1 job, 1 bot and 2 sessions are still working.');
  });

  it('names up to three', () => {
    expect(closeList(['a', 'b', 'c'].map((name) => work(name)))).toEqual(['a', 'b', 'c']);
    expect(closeList(['a', 'b', 'c', 'd', 'e'].map((name) => work(name)))).toEqual(['a', 'b', 'c', 'and 2 more']);
    expect(closeWaiting(['a', 'b', 'c', 'd'].map((name) => work(name)))).toBe('Vocs Code closes when 4 jobs are done: “a”, “b”, “c” and 1 more.');
  });

  it('says what needs the user, and what may never end', () => {
    expect(closeHeldUp([work('a')])).toEqual([]);
    expect(closeHeldUp([work('a', 'needs-you'), work('b', 'needs-you'), work('c', 'endless')])).toEqual([
      '“a” and “b” need your answer before they can finish.', '“c” has something running in the background that may never end by itself.'
    ]);
  });

  it('never names more than three in all', () => {
    const all = [...['a', 'b'].map((name) => work(name, 'needs-you')), ...['c', 'd', 'e'].map((name) => work(name, 'endless')), work('f')];
    expect([...closeList(all), ...closeHeldUp(all)].join(' ')).not.toMatch(/“?[def]”/);
    expect(closeHeldUp(all)).toEqual(['“a” and “b” need your answer before they can finish.', '“c” and 2 more have something running in the background that may never end by itself.']);
    expect(closeHeldUp([...['a', 'b', 'c'].map((name) => work(name, 'needs-you')), work('d', 'endless')])[1]).toBe('1 other has something running in the background that may never end by itself.');
  });
});
