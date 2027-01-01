/** @vitest-environment jsdom */
/**
 * Component tests for the windowed transcript: long sessions mount only the visible rows,
 * short sessions still render every row.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Transcript, UserMessage } from '../src/renderer/src/components/Transcript';
import { useStore } from '../src/renderer/src/store';
import { fmtStamp, fmtStampFull } from '../src/renderer/src/format';
import type { SessionMeta, TranscriptItem } from '../src/shared/types';

const scrollPos = new WeakMap<Element, number>();
const originals = {
  clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight'),
  scrollHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight'),
  scrollTop: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTop'),
  scrollIntoView: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
};

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 600 });
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 60_000 });
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get(this: Element) {
      return scrollPos.get(this) ?? 0;
    },
    set(this: Element, value: number) {
      scrollPos.set(this, value);
    }
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useStore.setState({ transcripts: {}, loaded: {}, searchJump: null, transcriptStarts: {}, transcriptEarlier: {}, transcriptFloors: {} });
  for (const [name, descriptor] of Object.entries(originals)) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  }
});

const session = { id: 's1', title: 't', cwd: '/w', status: 'idle', config: { harness: 'native' }, harnessRef: {}, usage: {} } as unknown as SessionMeta;

function messages(count: number): TranscriptItem[] {
  return Array.from({ length: count }, (_, i) => ({ id: `a${i}`, kind: 'assistant', ts: i, text: `message ${i}`, phase: 'final' }) as TranscriptItem);
}

describe('user message actions', () => {
  it('shows its timestamp, copies its text, and opens an edit control', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const ts = new Date('2026-03-14T15:15:00').getTime();
    const { container } = render(<UserMessage sessionId="s1" item={{ id: 'u1', kind: 'user', ts, text: 'Message to copy' }} />);

    const time = container.querySelector('.msg-user-meta time.stamp');
    expect(time?.getAttribute('datetime')).toBe(new Date(ts).toISOString());
    expect(time?.textContent).toBe(fmtStamp(ts));
    expect(time?.getAttribute('title')).toBe(fmtStampFull(ts));
    fireEvent.click(screen.getByRole('button', { name: 'Copy message' }));
    expect(writeText).toHaveBeenCalledWith('Message to copy');
    fireEvent.click(screen.getByRole('button', { name: 'Edit and rerun message' }));
    expect((screen.getByRole('textbox', { name: 'Edit message' }) as HTMLTextAreaElement).value).toBe('Message to copy');
  });

  it('reports images a remote view left behind instead of silently showing none', () => {
    const { rerender } = render(<UserMessage item={{ id: 'u1', kind: 'user', ts: 1, text: 'look' }} />);
    expect(screen.queryByText(/image[s]? not shown/)).toBeNull();
    rerender(<UserMessage item={{ id: 'u1', kind: 'user', ts: 1, text: 'look', imagesOmitted: 2 }} />);
    expect(screen.getByText('2 images not shown')).toBeTruthy();
    rerender(<UserMessage item={{ id: 'u2', kind: 'user', ts: 1, text: 'look', imagesOmitted: 1 }} />);
    expect(screen.getByText('1 image not shown')).toBeTruthy();
  });
});

describe('turn completion timestamps', () => {
  it('shows each turn’s recorded local completion time, including turns without usage', () => {
    const timestamps = [new Date('2026-03-14T15:15:12Z').getTime(), new Date('2026-03-15T04:02:03Z').getTime()];
    const turns: TranscriptItem[] = timestamps.map((ts, i) => ({ id: `turn${i}`, kind: 'turn', ts, status: 'completed' }));
    useStore.setState({ transcripts: { s1: turns.slice(0, 1) }, loaded: { s1: true }, searchJump: null });
    const { container, rerender } = render(<Transcript session={session} />);
    act(() => useStore.setState({ transcripts: { s1: turns } }));

    const checkTimes = () => {
      const footers = container.querySelectorAll('.turn-completed');
      expect(footers).toHaveLength(2);
      footers.forEach((footer, i) => {
        const date = new Date(timestamps[i]!);
        const time = footer.querySelector('time');
        expect(time).not.toBeNull();
        expect(time?.getAttribute('datetime')).toBe(date.toISOString());
        expect(time?.getAttribute('title')).toBe(date.toLocaleString());
        expect(time?.textContent).toBe(date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' }));
        expect(footer.textContent).toContain('Turn complete');
      });
    };
    checkTimes();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T00:00:00Z'));
    rerender(<Transcript session={{ ...session, title: 'reopened' }} />);
    checkTimes();
  });

  it.each(['interrupted', 'failed'] as const)('shows the recorded end time of a %s turn', (status) => {
    const ts = new Date('2026-03-14T15:15:12Z').getTime();
    useStore.setState({ transcripts: { s1: [{ id: 'turn', kind: 'turn', ts, status }] }, loaded: { s1: true }, searchJump: null });
    const { container } = render(<Transcript session={session} />);
    expect(container.querySelector(`.turn-${status} time`)?.getAttribute('datetime')).toBe(new Date(ts).toISOString());
  });
});

describe('windowed transcript', () => {
  it('mounts only the visible slice of a long transcript', () => {
    useStore.setState({ transcripts: { s1: messages(400) }, loaded: { s1: true }, showThinking: false, searchJump: null });
    const { container } = render(<Transcript session={session} />);
    const rows = container.querySelectorAll('.transcript-row');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(400);
    // A session opens at its end, so those are the rows drawn first.
    expect(screen.getByText('message 399')).toBeTruthy();
    expect(screen.queryByText('message 0')).toBeNull();
    const el = container.querySelector('.transcript') as HTMLElement;
    el.scrollTop = 0;
    fireEvent.scroll(el);
    expect(screen.getByText('message 0')).toBeTruthy();
    expect(screen.queryByText('message 399')).toBeNull();
    expect(container.querySelector('.transcript')?.classList.contains('virtual')).toBe(true);
  });

  it('consumes a deep-search jump and restores windowing without collapsing its command group', () => {
    vi.useFakeTimers();
    vi.stubGlobal('CSS', { escape: (id: string) => id });
    const scroll = vi.fn(function (this: HTMLElement) {
      this.closest('.transcript')!.scrollTop = 20_000;
    });
    HTMLElement.prototype.scrollIntoView = scroll;
    const items = messages(400);
    items.splice(200, 0,
      { id: 'cmd1', kind: 'tool', ts: 1, name: 'bash', hint: 'execute', status: 'done' },
      { id: 'cmd2', kind: 'tool', ts: 2, name: 'bash', hint: 'execute', status: 'done' },
      { id: 'turn', kind: 'turn', ts: 3, status: 'completed' });
    useStore.setState({ transcripts: { s1: items }, loaded: { s1: true }, showThinking: false, searchJump: { sessionId: 's1', itemId: 'cmd2', n: 1 } });
    const { container } = render(<Transcript session={session} />);
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-item-id="cmd2"]')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(2400); });
    expect(useStore.getState().searchJump).toBeNull();
    expect(container.querySelector('.transcript.virtual')).toBeTruthy();
    expect(container.querySelectorAll('.transcript-row').length).toBeLessThan(40);
    expect(container.querySelector('[data-item-id="cmd2"]')).toBeTruthy();
    expect(container.querySelector('.search-jump-hl')).toBeNull();
    act(() => useStore.setState({ transcripts: { s1: [...items, { id: 'new', kind: 'assistant', ts: 500, text: 'new reply', streaming: true }] } }));
    expect(container.querySelectorAll('.transcript-row').length).toBeLessThan(40);
    expect(container.querySelector('[data-item-id="cmd2"]')).toBeTruthy();
  });

  it('does not let an older highlight consume a replacement jump', () => {
    vi.useFakeTimers();
    vi.stubGlobal('CSS', { escape: (id: string) => id });
    HTMLElement.prototype.scrollIntoView = vi.fn();
    useStore.setState({ transcripts: { s1: messages(20) }, loaded: { s1: true }, searchJump: { sessionId: 's1', itemId: 'a2', n: 1 } });
    const { container } = render(<Transcript session={session} />);
    act(() => { vi.advanceTimersByTime(2000); });
    const newer = { sessionId: 's1', itemId: 'a5', n: 2 };
    act(() => useStore.setState({ searchJump: newer }));
    expect(container.querySelector('[data-item-id="a2"].search-jump-hl')).toBeNull();
    act(() => { vi.advanceTimersByTime(400); });
    expect(useStore.getState().searchJump).toBe(newer);
    expect(container.querySelector('[data-item-id="a5"].search-jump-hl')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(2000); });
    expect(useStore.getState().searchJump).toBeNull();
    expect(container.querySelector('.search-jump-hl')).toBeNull();
  });

  it('consumes a missing target once loaded rather than disabling windowing indefinitely', () => {
    vi.stubGlobal('CSS', { escape: (id: string) => id });
    useStore.setState({ transcripts: { s1: messages(400) }, loaded: { s1: true }, searchJump: { sessionId: 's1', itemId: 'deleted', n: 1 } });
    const { container } = render(<Transcript session={session} />);
    expect(useStore.getState().searchJump).toBeNull();
    expect(container.querySelectorAll('.transcript-row').length).toBeLessThan(40);
  });

  it('does not rerender an unchanged command group when only the answer streams', () => {
    let durationReads = 0;
    const command = (id: string): TranscriptItem => ({ id, kind: 'tool', ts: 1, name: 'bash', hint: 'execute', status: 'running', get durationMs() { durationReads++; return 10; } });
    const items: TranscriptItem[] = [command('cmd1'), command('cmd2'), { id: 'answer', kind: 'assistant', ts: 3, text: 'first', streaming: true }];
    useStore.setState({ transcripts: { s1: items }, loaded: { s1: true }, showThinking: false, searchJump: null });
    const { container } = render(<Transcript session={session} />);
    expect(container.querySelectorAll('.tool-card')).toHaveLength(2);
    durationReads = 0;
    act(() => useStore.setState({ transcripts: { s1: [...items.slice(0, 2), { id: 'answer', kind: 'assistant', ts: 3, text: 'finished answer', streaming: false }] } }));
    expect(screen.getByText('finished answer')).toBeTruthy();
    expect(container.querySelectorAll('.tool-card')).toHaveLength(2);
    expect(durationReads).toBe(0);
  });

  it('renders every row for a short transcript', () => {
    useStore.setState({ transcripts: { s1: messages(20) }, loaded: { s1: true }, showThinking: false, searchJump: null });
    const { container } = render(<Transcript session={session} />);
    expect(container.querySelectorAll('.transcript-row').length).toBe(20);
    expect(container.querySelector('.transcript')?.classList.contains('virtual')).toBe(false);
  });

  it('renders every row while the find bar is open', () => {
    useStore.setState({ transcripts: { s1: messages(400) }, loaded: { s1: true }, showThinking: false, searchJump: null });
    const { container } = render(<Transcript session={session} />);
    expect(container.querySelectorAll('.transcript-row').length).toBeLessThan(400);
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    expect(container.querySelectorAll('.transcript-row').length).toBe(400);
  });

  it('serves a paged window: Load earlier appears and pipes through loadEarlier', () => {
    const loadEarlier = vi.fn().mockResolvedValue(undefined);
    useStore.setState({ transcripts: { s1: messages(5) }, loaded: { s1: true }, transcriptStarts: { s1: 3 }, showThinking: false, searchJump: null, loadEarlier });
    render(<Transcript session={session} />);
    fireEvent.click(screen.getByRole('button', { name: 'Load earlier' }));
    expect(loadEarlier).toHaveBeenCalledWith('s1');
  });

  it('loads earlier messages by itself only near the top, not for opening at the end', () => {
    const loadEarlier = vi.fn().mockResolvedValue(undefined);
    useStore.setState({ transcripts: { s1: messages(400) }, loaded: { s1: true }, transcriptStarts: { s1: 3 }, showThinking: false, searchJump: null, loadEarlier });
    const { container } = render(<Transcript session={session} />);
    expect(loadEarlier).not.toHaveBeenCalled();
    const el = container.querySelector('.transcript') as HTMLElement;
    el.scrollTop = 100;
    fireEvent.scroll(el);
    expect(loadEarlier).toHaveBeenCalledWith('s1');
  });

  it('fills the screen of an opened conversation, up to a limit the reader can go past', async () => {
    // Everything folds into what fits the screen, so the view never leaves the top.
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 600 });
    const loadEarlier = vi.fn(async (id: string) => {
      useStore.setState((s) => ({ transcriptStarts: { ...s.transcriptStarts, [id]: (s.transcriptStarts[id] ?? 0) - 200 } }));
    });
    useStore.setState({ transcripts: { s1: messages(5) }, loaded: { s1: true }, transcriptStarts: { s1: 9_000 }, showThinking: false, searchJump: null, loadEarlier });
    await act(async () => { render(<Transcript session={session} />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(useStore.getState().transcriptStarts.s1).toBe(7_000);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Load earlier' })); });
    expect(useStore.getState().transcriptStarts.s1).toBe(6_800);
  });

  it('says an earlier part is loading, and offers a retry when it failed', () => {
    const loadEarlier = vi.fn().mockResolvedValue(undefined);
    useStore.setState({ transcripts: { s1: messages(5) }, loaded: { s1: true }, transcriptStarts: { s1: 300 }, transcriptEarlier: { s1: {} }, showThinking: false, searchJump: null, loadEarlier });
    render(<Transcript session={session} />);
    expect(screen.getByRole('status').textContent).toContain('Loading earlier messages');
    act(() => useStore.setState({ transcriptEarlier: { s1: { error: 'read failed' } } }));
    expect(loadEarlier).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(loadEarlier).toHaveBeenCalledWith('s1');
  });

  it('reads the older messages for find and for a search result that is not loaded', async () => {
    const loadEarlier = vi.fn().mockResolvedValue(undefined);
    HTMLElement.prototype.scrollIntoView = vi.fn();
    useStore.setState({ transcripts: { s1: messages(5) }, loaded: { s1: true }, transcriptStarts: { s1: 500 }, showThinking: false, searchJump: { sessionId: 's1', itemId: 'old', n: 1 }, loadEarlier });
    const { container } = render(<Transcript session={session} />);
    expect(loadEarlier).toHaveBeenCalledWith('s1', 2000);
    // Still wanted: the result is not given up because its row is missing.
    expect(useStore.getState().searchJump).not.toBeNull();
    const old = { id: 'old', kind: 'assistant', ts: 0, text: 'old answer', phase: 'final' } as TranscriptItem;
    await act(async () => useStore.setState({ transcripts: { s1: [old, ...messages(5)] }, transcriptStarts: { s1: 400 } }));
    expect(container.querySelector('[data-item-id="old"]')?.classList.contains('search-jump-hl')).toBe(true);

    loadEarlier.mockClear();
    act(() => useStore.setState({ searchJump: null }));
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    expect(loadEarlier).toHaveBeenCalledWith('s1', 2000);
    expect(screen.getByRole('status').textContent).toContain('Older messages');
  });

  it('keeps the reading position when older items are prepended', () => {
    // Height proportional to the rendered rows, so the prepend visibly grows the list above.
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        const rows = this.querySelectorAll('.transcript-row').length;
        return rows ? rows * 100 : 600;
      }
    });
    useStore.setState({ transcripts: { s1: messages(10) }, loaded: { s1: true }, showThinking: false, searchJump: null });
    const { container } = render(<Transcript session={session} />);
    const el = container.querySelector('.transcript') as HTMLElement;
    el.scrollTop = 250;
    fireEvent.scroll(el);
    const older = Array.from({ length: 5 }, (_, i) => ({ id: `old${i}`, kind: 'assistant', ts: -i, text: `older ${i}`, phase: 'final' }) as TranscriptItem);
    act(() => { useStore.setState({ transcripts: { s1: [...older, ...messages(10)] } }); });
    // Five rows (500px) were added above; the same content must sit at the same distance from the top.
    expect(el.scrollTop).toBe(750);
  });
});
