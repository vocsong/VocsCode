/** @vitest-environment jsdom */
/** Inline merge requests can confirm either GitHub merge method without opening the PR dialog. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MergeRequestCard } from '../src/renderer/src/components/transcript/MergeRequestCard';
import { useStore } from '../src/renderer/src/store';
import type { GitMergePreview, MergeCard, SessionMeta } from '../src/shared/types';

const invokeMock = vi.fn();
(window as unknown as { harness: unknown }).harness = {
  platform: 'win32', invoke: invokeMock, on: vi.fn().mockReturnValue(() => undefined), can: () => true
};

const head = 'a'.repeat(40);
const url = 'https://github.com/acme/repo/pull/7';
const session: SessionMeta = {
  id: 's1', title: 'Review', createdAt: 1, updatedAt: 2,
  config: { harness: 'pi', projectRoot: 'G:/proj/a', permissionMode: 'ask' },
  cwd: 'G:/proj/a', status: 'idle', harnessRef: {},
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
};
const request: MergeCard = {
  sessionId: 's1', source: 'tool', url, head, base: 'main',
  summary: 'Ship the widget.', reason: 'Owner review.'
};
const preview = (drafts: GitMergePreview['drafts']): GitMergePreview => ({
  head, base: 'main', branch: 'feature/widget', drafts
});
const bothDrafts: GitMergePreview['drafts'] = {
  SQUASH: { title: 'Ship the widget (#7)', body: 'Adds the widget.' },
  MERGE: { title: 'Merge pull request #7 from acme/feature/widget', body: 'Ship the widget' }
};

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (channel: string) => {
    if (channel === 'git:mergePreview') return preview(bothDrafts);
    if (channel === 'git:mergeCard') return { ok: true };
    return {};
  });
  useStore.setState({ sessions: [session], openPullRequestLink: vi.fn() });
});

afterEach(cleanup);

async function renderCard(overrides: Partial<typeof request> = {}) {
  const result = render(<MergeRequestCard sessionId="s1" itemId="merge_1" request={{ ...request, ...overrides }} />);
  await act(async () => {});
  return result;
}

describe('Merge request card', () => {
  it('offers both GitHub methods and sends the selected merge commit draft', async () => {
    await renderCard();
    expect(screen.getByRole('button', { name: 'Confirm squash and merge' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Merge method'), { target: { value: 'MERGE' } });
    expect(screen.getByText('Merge commit details')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Confirm merge' })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm merge' }));
    });
    expect(invokeMock).toHaveBeenCalledWith('git:mergeCard', {
      sessionId: 's1', itemId: 'merge_1', action: 'merge', url, head, base: 'main',
      title: bothDrafts.MERGE!.title, body: bothDrafts.MERGE!.body
    });
  });

  it('defaults directly to a merge commit when squash is unavailable', async () => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === 'git:mergePreview') return preview({ MERGE: bothDrafts.MERGE });
      if (channel === 'git:mergeCard') return { ok: true };
      return {};
    });
    await renderCard();
    expect(screen.queryByLabelText('Merge method')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm merge' }));
    });
    expect(invokeMock).toHaveBeenCalledWith('git:mergeCard', expect.objectContaining({
      action: 'merge', title: bothDrafts.MERGE!.title, body: bothDrafts.MERGE!.body
    }));
  });

  it('honors a requested merge method when both are allowed', async () => {
    await renderCard({ method: 'MERGE' });
    expect((screen.getByLabelText('Merge method') as HTMLSelectElement).value).toBe('MERGE');
    expect(screen.getByRole('button', { name: 'Confirm merge' })).toBeTruthy();
  });

  it('labels a resolved merge commit separately from a squash', async () => {
    const { rerender } = render(<MergeRequestCard sessionId="s1" itemId="merge_1" request={{ ...request, outcome: 'merged', method: 'MERGE' }} />);
    expect(screen.getByText('Merged with a merge commit')).toBeTruthy();
    rerender(<MergeRequestCard sessionId="s1" itemId="merge_1" request={{ ...request, outcome: 'merged', method: 'SQUASH' }} />);
    expect(screen.getByText('Squashed and merged')).toBeTruthy();
    expect(invokeMock).not.toHaveBeenCalledWith('git:mergeCard', expect.anything());
  });
});
