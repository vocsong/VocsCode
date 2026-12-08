import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TranscriptItem } from '../src/shared/types';

let store: typeof import('../src/renderer/src/store').useStore;
let frame: FrameRequestCallback | undefined;
const assistant = (id: string, text = ''): TranscriptItem => ({ id, kind: 'assistant', ts: 1, text });
const delta = (id: string, textDelta: string) => store.getState().applyEvent({ sessionId: 's', ts: 1, event: { type: 'item.delta', id, textDelta } });
const flush = () => { const run = frame!; frame = undefined; run(0); };

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal('window', { harness: { platform: 'win32', invoke: vi.fn(), on: vi.fn() } });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frame = callback; return 1; });
  store = (await import('../src/renderer/src/store')).useStore;
});
afterEach(() => vi.unstubAllGlobals());

it('does not rebuild the closed history lookup across streaming frames and full upserts', () => {
  let reads = 0;
  const history = Array.from({ length: 20_000 }, (_, i): TranscriptItem => ({
    get id() { reads++; return `old-${i}`; }, kind: 'assistant', ts: 1, text: 'closed',
  }));
  store.getState().replaceTranscript('s', [...history, assistant('live')]);
  delta('live', 'warm');
  flush();
  reads = 0;
  for (let i = 0; i < 100; i++) {
    delta('live', '.');
    flush();
  }
  store.getState().applyEvent({ sessionId: 's', ts: 2, event: { type: 'item.upsert', item: assistant('live', 'final') } });
  expect(store.getState().transcripts.s.at(-1)).toEqual(assistant('live', 'final'));
  expect(store.getState().transcripts.s[0]).toBe(history[0]);
  expect(reads).toBe(0);
});

it('keeps first duplicate semantics and invalidates indexes on replace, clear and prepend', () => {
  const original = [assistant('same', 'first'), assistant('same', 'second')];
  store.getState().replaceTranscript('s', original);
  delta('same', '+'); flush();
  expect(store.getState().transcripts.s.map((item) => item.kind === 'assistant' && item.text)).toEqual(['first+', 'second']);
  store.getState().replaceTranscript('s', [assistant('other'), ...original]);
  delta('same', '!'); flush();
  expect(store.getState().transcripts.s[1]).toEqual(assistant('same', 'first!'));
  expect(original[0]).toEqual(assistant('same', 'first'));
  store.getState().clearTranscriptLocal('s');
  delta('same', 'stale'); flush();
  expect(store.getState().transcripts.s).toEqual([]);
  store.getState().applyEvent({ sessionId: 's', ts: 2, event: { type: 'item.upsert', item: assistant('same', 'new') } });
  delta('same', '+'); flush();
  expect(store.getState().transcripts.s).toEqual([assistant('same', 'new+')]);
});

it('does not publish frames that cannot change capped output or the item kind', () => {
  const items: TranscriptItem[] = [
    { id: 'tool', kind: 'tool', ts: 1, name: 'shell', status: 'running', output: 'x'.repeat(30_000) },
    { id: 'user', kind: 'user', ts: 1, text: 'prompt' }, assistant('live'),
  ];
  store.getState().replaceTranscript('s', items);
  const notify = vi.fn();
  const unsubscribe = store.subscribe(notify);
  store.getState().applyEvent({ sessionId: 's', ts: 1, event: { type: 'item.delta', id: 'tool', outputDelta: 'discarded' } });
  delta('user', 'ignored');
  delta('live', '');
  flush();
  unsubscribe();
  expect(store.getState().transcripts.s).toBe(items);
  expect(notify).not.toHaveBeenCalled();
});
