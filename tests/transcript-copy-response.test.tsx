/** @vitest-environment jsdom */
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { Transcript } from '../src/renderer/src/components/Transcript';
import { search } from '../src/renderer/src/components/TranscriptFind';
import { useStore } from '../src/renderer/src/store';
import type { SessionMeta, TranscriptItem } from '../src/shared/types';

const session: SessionMeta = {
  id: 'copy-session', title: 'Copy response', cwd: '/project', status: 'running', createdAt: 1, updatedAt: 1,
  config: { harness: 'native', projectRoot: '/project', permissionMode: 'ask' }, harnessRef: {},
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
};
const markdown = '\n## Result\n\n- **Pass**\n- [Details](https://example.test)\n\n```ts\nconst ok = true;\n```\n\n';
const reply = { id: 'reply', kind: 'assistant', ts: 2, text: markdown, thinking: 'Reasoning should stay here.' } as const;
const copyResponse = { name: 'Copy response', exact: true } as const;
const initial = useStore.getState();

function mount(items: TranscriptItem[]) {
  useStore.setState({
    loaded: { [session.id]: true }, transcripts: { [session.id]: items }, showThinking: true
  });
  return render(<Transcript session={session} />);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useStore.setState(initial, true);
});

it('copies only the selected reply as exact raw Markdown', async () => {
  const user = userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  mount([reply, { id: 'neighbor', kind: 'assistant', ts: 3, text: 'Neighboring reply.' }]);
  await user.click(screen.getByRole('button', { name: 'Thinking' }));
  expect(screen.getByText('Reasoning should stay here.')).toBeTruthy();
  const buttons = screen.getAllByRole('button', copyResponse);
  expect(buttons).toHaveLength(2);
  const copy = buttons[0]!;
  expect(copy.getAttribute('title')).toBe('Copy response');
  copy.focus();
  await user.keyboard('{Enter}');
  expect(writeText.mock.calls).toEqual([[markdown]]);
  expect(useStore.getState().toasts).toEqual([{ id: expect.any(String), kind: 'success', text: 'Response copied' }]);
});

it('finds Copy response in reply text without counting the Copy response buttons', () => {
  const text = 'Copy response is the label I used.';
  const { container } = mount([reply, { id: 'neighbor', kind: 'assistant', ts: 3, text }]);
  // Icon-only buttons: the name comes from aria-label, with no visible label text.
  expect(screen.getAllByRole('button', copyResponse).map((button) => button.textContent?.trim()))
    .toEqual(['', '']);

  const matches = search(container, 'Copy response');
  expect(matches).toHaveLength(1);
  expect(matches[0]?.map((range) => range.toString())).toEqual(['Copy response']);
  expect(matches[0]?.[0]?.startContainer.parentElement).toBe(screen.getByText(text));
});

it('offers copy as soon as that reply finishes, not for streaming or blank replies', async () => {
  const user = userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  mount([
    { ...reply, text: 'Partial reply', streaming: true },
    { id: 'blank', kind: 'assistant', ts: 3, text: ' \t\n' },
    { id: 'reasoning-only', kind: 'assistant', ts: 4, text: '', thinking: 'Only thinking.' }
  ]);
  expect(screen.getByText('Partial reply')).toBeTruthy();
  expect(screen.queryByRole('button', copyResponse)).toBeNull();

  // A row can finish while the session is still running, without a phase or a turn footer.
  act(() => useStore.getState().applyEvent({ sessionId: session.id, ts: 5, event: { type: 'item.upsert', item: reply } }));
  await user.click(screen.getByRole('button', copyResponse));
  expect(writeText.mock.calls).toEqual([[markdown]]);
});

it('reports clipboard denial without claiming the response was copied', async () => {
  const user = userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new DOMException('Clipboard access denied', 'NotAllowedError'));
  mount([reply]);
  await user.click(screen.getByRole('button', copyResponse));
  expect(writeText.mock.calls).toEqual([[markdown]]);
  expect(useStore.getState().toasts).toEqual([{ id: expect.any(String), kind: 'error', text: 'Could not copy response' }]);
});
