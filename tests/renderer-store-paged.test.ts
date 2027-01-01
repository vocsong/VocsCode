import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionEvent, SessionMeta, TranscriptItem } from '../src/shared/types';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const assistant = (id: string, text = ''): TranscriptItem => ({ id, kind: 'assistant', ts: 1, text });
const meta = (id: string): SessionMeta => ({
  id, title: id, createdAt: 1, updatedAt: 1, cwd: '/repo', status: 'idle', harnessRef: {},
  config: { harness: 'native', permissionMode: 'ask', projectRoot: '/repo' },
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 },
});
const settings = { remote: { viewOnly: false } } as never;

type Page = { items: TranscriptItem[]; start: number; total: number; seq: number };

let storeModule: typeof import('../src/renderer/src/store');
let useStore: typeof import('../src/renderer/src/store').useStore;
let frames: FrameRequestCallback[];
let invoke: ReturnType<typeof vi.fn>;
let onSpy: ReturnType<typeof vi.fn>;
const page = (items: TranscriptItem[], start: number, total: number, seq: number): Page => ({ items, start, total, seq });

const emit = (sessionId: string, event: SessionEvent, seq?: number) => useStore.getState().applyEvent({ sessionId, event, ts: 1, seq });
const delta = (sessionId: string, id: string, textDelta: string, seq?: number) => emit(sessionId, { type: 'item.delta', id, textDelta }, seq);
const textOf = (id: string) => useStore.getState().transcripts[id]?.filter((i) => i.kind === 'assistant').map((i) => (i.kind === 'assistant' ? i.text : '')).join('');

function flushFrame() {
  expect(frames).toHaveLength(1);
  frames.shift()!(0);
}

beforeEach(async () => {
  vi.resetModules();
  frames = [];
  invoke = vi.fn();
  onSpy = vi.fn(() => () => undefined);
  vi.stubGlobal('window', { harness: { platform: 'win32', invoke, on: onSpy } });
  vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => { frames.push(callback); return frames.length; }));
  storeModule = await import('../src/renderer/src/store');
  storeModule.configureStore({ probeAvailabilityOnBoot: false, openFirstSessionOnBoot: false });
  useStore = storeModule.useStore;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('paged transcript loading', () => {
  it('replays only events past the page floor, to the exact final text', async () => {
    const tail = deferred<Page>();
    invoke.mockImplementation((channel: string) => {
      if (channel === 'sessions:transcriptPage') return tail.promise;
      return Promise.reject(new Error(`unexpected ${channel}`));
    });
    const loading = useStore.getState().loadTranscript('s1');
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledWith('sessions:transcriptPage', { id: 's1' });

    // These land while the page is in flight, so they must be held, not applied to an empty list.
    delta('s1', 'a1', ' there', 6);
    delta('s1', 'a1', ' stale', 5);
    tail.resolve(page([assistant('a1', 'Hello')], 0, 1, 5));
    await loading;
    flushFrame();
    expect(textOf('s1')).toBe('Hello there');

    delta('s1', 'a1', '!', 7);
    flushFrame();
    expect(textOf('s1')).toBe('Hello there!');
    expect(useStore.getState().transcriptFloors.s1).toBe(5);
  });

  it('prepends earlier pages and keeps applying events against the same floor', async () => {
    const earlier = deferred<Page>();
    invoke.mockImplementation((channel: string, request: { id: string; before?: string }) => {
      if (channel === 'sessions:transcriptPage' && request.before === 'b') return earlier.promise;
      if (channel === 'sessions:transcriptPage') return Promise.resolve(page([assistant('b', 'B'), assistant('c', 'C')], 2, 4, 9));
      return Promise.reject(new Error(`unexpected ${channel}`));
    });
    await useStore.getState().loadTranscript('s1');
    expect(useStore.getState().transcriptStarts.s1).toBe(2);

    const first = useStore.getState().loadEarlier('s1');
    const second = useStore.getState().loadEarlier('s1');
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledTimes(2);
    delta('s1', 'b', '!', 12);
    earlier.resolve(page([assistant('a', 'A'), assistant('a2', 'A2')], 0, 4, 11));
    await Promise.all([first, second]);
    flushFrame();
    expect(useStore.getState().transcripts.s1).toEqual([assistant('a', 'A'), assistant('a2', 'A2'), assistant('b', 'B!'), assistant('c', 'C')]);
    expect(useStore.getState().transcriptStarts.s1).toBe(0);
    expect(useStore.getState().transcriptFloors.s1).toBe(9);
  });

  it('loadEarlier is a no-op when the window already starts at the transcript head', async () => {
    invoke.mockResolvedValue(page([assistant('a', 'A')], 0, 1, 3));
    await useStore.getState().loadTranscript('s1');
    await useStore.getState().loadEarlier('s1');
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

describe('a conversation loaded in parts', () => {
  const user = (id: string): TranscriptItem => ({ id, kind: 'user', ts: 1, text: id });
  const tool = (id: string, output = ''): TranscriptItem => ({ id, kind: 'tool', ts: 1, name: 'shell', status: 'running', output });
  const upsert = (id: string, item: TranscriptItem, seq: number, update?: true) => useStore.getState().applyEvent({ sessionId: id, event: { type: 'item.upsert', item }, ts: 1, seq, ...(update ? { update } : {}) });
  const ids = (id = 's1') => useStore.getState().transcripts[id]?.map((item) => item.id);
  const tick = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  /** Opens s1 on its newest part, then answers each later read with the next of `reads`. */
  async function open(first: Page, ...reads: Promise<Page>[]) {
    invoke.mockResolvedValueOnce(first);
    for (const read of reads) invoke.mockReturnValueOnce(read);
    await useStore.getState().loadTranscript('s1');
  }

  it('keeps live messages once and in order around an earlier part', async () => {
    const earlier = deferred<Page>();
    await open(page([user('c'), assistant('d', 'D')], 2, 4, 10), earlier.promise);
    const loading = useStore.getState().loadEarlier('s1');
    await tick();
    upsert('s1', user('e'), 11);
    delta('s1', 'd', '+', 12);
    // Output of a step in the older part: the first is already in the page, the second is not.
    emit('s1', { type: 'item.delta', id: 'b', outputDelta: 'two ' }, 13);
    emit('s1', { type: 'item.delta', id: 'b', outputDelta: 'three' }, 15);
    earlier.resolve(page([user('a'), tool('b', 'one two ')], 0, 5, 14));
    await loading;
    flushFrame();
    expect(useStore.getState().transcripts.s1).toEqual([user('a'), tool('b', 'one two three'), user('c'), assistant('d', 'D+'), user('e')]);
    expect(useStore.getState().transcriptEarlier.s1).toBeUndefined();
  });

  it('does not put an older step that changes at the end of the conversation', async () => {
    await open(page([user('c')], 2, 3, 10));
    const version = useStore.getState().changesVersion;
    upsert('s1', { ...tool('b'), status: 'completed' } as TranscriptItem, 11, true);
    upsert('s1', user('d'), 12);
    expect(ids()).toEqual(['c', 'd']);
    expect(useStore.getState().changesVersion).toBeGreaterThanOrEqual(version);
  });

  it('drops an earlier part that was on its way when the conversation was cleared', async () => {
    const earlier = deferred<Page>();
    await open(page([user('c')], 2, 3, 10), earlier.promise, Promise.resolve(page([], 0, 0, 12)));
    const loading = useStore.getState().loadEarlier('s1');
    await tick();
    const clearing = useStore.getState().clearTranscriptLocal('s1');
    await tick();
    earlier.resolve(page([user('a'), user('b')], 0, 3, 11));
    await Promise.all([loading, clearing]);
    upsert('s1', user('new'), 13);
    expect(ids()).toEqual(['new']);
    expect(useStore.getState().transcriptStarts.s1).toBe(0);
    expect(useStore.getState().transcriptEarlier.s1).toBeUndefined();
  });

  it('drops the first part that was on its way when the conversation was cleared', async () => {
    const stale = deferred<Page>();
    invoke.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(page([], 0, 0, 12));
    const loading = useStore.getState().loadTranscript('s1');
    await tick();
    upsert('s1', user('old'), 11);
    const clearing = useStore.getState().clearTranscriptLocal('s1');
    upsert('s1', user('new'), 13);
    await clearing;
    stale.resolve(page([user('a')], 0, 1, 10));
    await loading;
    expect(ids()).toEqual(['new']);
  });

  it('keeps what arrived when the reader leaves while an earlier part is loading', async () => {
    const earlier = deferred<Page>();
    await open(page([user('c')], 2, 3, 10), earlier.promise);
    const loading = useStore.getState().loadEarlier('s1');
    await tick();
    upsert('s1', user('d'), 11);
    useStore.getState().trimTranscript('s1');
    expect(ids()).toEqual(['c', 'd']);
    earlier.resolve(page([user('a'), user('b')], 0, 4, 11));
    await loading;
    upsert('s1', user('e'), 12);
    expect(ids()).toEqual(['c', 'd', 'e']);
    expect(useStore.getState().transcriptStarts.s1).toBe(2);
    expect(useStore.getState().transcriptEarlier.s1).toBeUndefined();
  });

  it('lets go of far-back parts after leaving, and reads them again on return', async () => {
    const all = Array.from({ length: 1_000 }, (_, i) => user(`m${i}`));
    await open(page(all, 0, 1_000, 10), Promise.resolve(page(all.slice(600, 800), 600, 1_000, 10)));
    useStore.getState().trimTranscript('s1');
    expect(useStore.getState().transcripts.s1).toEqual(all.slice(800));
    expect(useStore.getState().transcriptStarts.s1).toBe(800);
    await useStore.getState().loadEarlier('s1');
    expect(invoke).toHaveBeenLastCalledWith('sessions:transcriptPage', { id: 's1', before: 'm800', end: 800 });
    expect(useStore.getState().transcripts.s1).toEqual(all.slice(600));
  });

  it('never lets go of an approval still waiting for an answer', async () => {
    const waiting = { id: 'ask', kind: 'approval', ts: 1, title: 'Run', options: [] } as unknown as TranscriptItem;
    const all = [user('first'), waiting, ...Array.from({ length: 900 }, (_, i) => user(`m${i}`))];
    await open(page(all, 0, all.length, 10));
    useStore.getState().trimTranscript('s1');
    expect(ids()).toContain('ask');
  });

  it('a conversation nobody is looking at stays bounded while it streams', async () => {
    await open(page([user('first')], 0, 1, 0));
    for (let i = 1; i <= 3_000; i++) upsert('s1', user(`m${i}`), i);
    const list = useStore.getState().transcripts.s1 ?? [];
    expect(list.length).toBeLessThanOrEqual(1_400);
    expect(list.at(-1)?.id).toBe('m3000');
    expect((useStore.getState().transcriptStarts.s1 ?? 0) + list.length).toBe(3_001);
  });

  it('takes the next request the moment an earlier part has joined, with nothing lost in between', async () => {
    const earlier = deferred<Page>();
    await open(page([user('e')], 4, 5, 10), earlier.promise, Promise.resolve(page([user('a'), user('b')], 0, 6, 12)));
    let again: Promise<void> | undefined;
    const unsubscribe = useStore.subscribe((s) => {
      if (!s.transcriptEarlier.s1 && s.transcriptStarts.s1 === 2) again ??= s.loadEarlier('s1');
    });
    const loading = useStore.getState().loadEarlier('s1');
    await tick();
    upsert('s1', user('f'), 11);
    earlier.resolve(page([user('c'), user('d')], 2, 6, 11));
    await loading;
    await again;
    unsubscribe();
    expect(ids()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(useStore.getState().transcriptEarlier.s1).toBeUndefined();
  });

  it('shows a failed earlier part as an error that a retry clears, and loses nothing meanwhile', async () => {
    const failing = deferred<Page>();
    await open(page([user('c')], 2, 3, 10), failing.promise, Promise.resolve(page([user('a'), user('b')], 0, 4, 12)));
    const loading = useStore.getState().loadEarlier('s1');
    expect(useStore.getState().transcriptEarlier.s1).toEqual({});
    await tick();
    upsert('s1', user('d'), 11);
    failing.reject(new Error('read failed'));
    await loading;
    expect(useStore.getState().transcriptEarlier.s1).toEqual({ error: 'read failed' });
    expect(ids()).toEqual(['c', 'd']);
    await useStore.getState().loadEarlier('s1');
    expect(ids()).toEqual(['a', 'b', 'c', 'd']);
    expect(useStore.getState().transcriptEarlier.s1).toBeUndefined();
  });
});

describe('resync and reset', () => {
  it('resync re-reads settings, list and focus, then replaces the window without blanking it', async () => {
    useStore.setState({ sessions: [meta('s1')], activeId: 's1', transcripts: { s1: [assistant('old', 'old')] }, loaded: { s1: true }, transcriptFloors: { s1: 3 } });
    const fresh = deferred<Page>();
    invoke.mockImplementation((channel: string) => {
      if (channel === 'settings:get') return Promise.resolve(settings);
      if (channel === 'sessions:list') return Promise.resolve([meta('s1')]);
      if (channel === 'desktop:focus') return Promise.resolve({ sessionId: 's1', at: 4, windowFocused: true });
      if (channel === 'sessions:transcriptPage') return fresh.promise;
      return Promise.reject(new Error(`unexpected ${channel}`));
    });
    const syncing = useStore.getState().resync();
    await Promise.resolve();
    await Promise.resolve();
    // The old items stay on screen while the fresh window is in flight.
    expect(useStore.getState().transcripts.s1).toEqual([assistant('old', 'old')]);
    fresh.resolve(page([assistant('new', 'new')], 0, 1, 8));
    await syncing;
    expect(useStore.getState().transcripts.s1).toEqual([assistant('new', 'new')]);
    expect(useStore.getState().transcriptFloors.s1).toBe(8);
    expect(useStore.getState().desktopFocus).toMatchObject({ sessionId: 's1' });
  });

  it('reset discards an in-flight page from the previous host and keeps one push subscription', async () => {
    const stale = deferred<Page>();
    invoke.mockImplementation((channel: string) => {
      if (channel === 'settings:get') return Promise.resolve(settings);
      if (channel === 'sessions:list') return Promise.resolve([]);
      if (channel === 'desktop:focus') return Promise.resolve({ sessionId: null, at: 0, windowFocused: false });
      if (channel === 'terminal:list') return Promise.resolve([]);
      if (channel === 'sessions:transcriptPage') return stale.promise;
      return Promise.reject(new Error(`unexpected ${channel}`));
    });
    useStore.setState({ sessions: [meta('s1')] });
    await useStore.getState().boot();
    const subscriptions = onSpy.mock.calls.length;
    const loading = useStore.getState().loadTranscript('s1');
    await Promise.resolve();
    useStore.getState().reset();
    expect(useStore.getState().transcripts).toEqual({});
    stale.resolve(page([assistant('stale', 'stale')], 0, 1, 2));
    await loading;
    expect(useStore.getState().transcripts).toEqual({});

    await useStore.getState().boot();
    expect(onSpy).toHaveBeenCalledTimes(subscriptions);
    expect(useStore.getState().booted).toBe(true);
  });

  it('never invokes a channel the host refuses', async () => {
    const refused = new Set(['terminal:list', 'update:state', 'agent:state', 'desktop:focus', 'closing:state']);
    (window as unknown as { harness: { can?: (channel: string) => boolean } }).harness.can = (channel: string) => !refused.has(channel);
    invoke.mockImplementation((channel: string) => {
      if (channel === 'settings:get') return Promise.resolve(settings);
      if (channel === 'sessions:list') return Promise.resolve([]);
      return Promise.reject(new Error(`refused channel invoked: ${channel}`));
    });
    await useStore.getState().boot();
    // The refused set above is what must never be invoked, so boot's call list is exactly the
    // channels it can serve.
    expect(invoke.mock.calls.map(([channel]) => channel).sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0))).toEqual(['sessions:list', 'settings:get']);
    expect(useStore.getState().terminals).toEqual([]);
  });
});
