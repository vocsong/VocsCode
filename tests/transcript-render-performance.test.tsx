/** @vitest-environment jsdom */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Transcript } from '../src/renderer/src/components/Transcript';
import { useStore } from '../src/renderer/src/store';
import type { SessionMeta, TranscriptItem } from '../src/shared/types';

afterEach(() => { cleanup(); vi.restoreAllMocks(); useStore.setState({ transcripts: {}, loaded: {} }); });

it('does not read closed message bodies again while the live turn streams', () => {
  const session = { id: 's_perf', title: 'Performance', cwd: '/repo', status: 'running',
    config: { harness: 'native' }, harnessRef: {}, usage: {} } as SessionMeta;
  let textReads = 0;
  const history: TranscriptItem[] = Array.from({ length: 2_000 }, (_, i) => ({
    id: `a${i}`, kind: 'assistant', ts: 1, get text() { textReads++; return `closed message ${i}`; },
  }));
  history.push({ id: 'closed', kind: 'turn', ts: 2, status: 'completed' });
  history.push({ id: 'prompt', kind: 'user', ts: 3, text: 'continue' });
  const update = (text: string) => useStore.setState({ transcripts: { [session.id]: [
    ...history, { id: 'live', kind: 'assistant', ts: 4, text, streaming: true },
  ] } });
  useStore.setState({ sessions: [session], loaded: { [session.id]: true }, searchJump: null });
  update('hello');
  const { container } = render(<Transcript session={session} />);
  textReads = 0;
  for (let i = 0; i < 30; i++) act(() => update(`hello ${i}`));
  expect(container.querySelectorAll('.msg-assistant').length).toBeLessThan(50);
  expect(textReads).toBe(0);
});
