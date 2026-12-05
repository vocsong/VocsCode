/** @vitest-environment jsdom */
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { UserMessage } from '../src/renderer/src/components/transcript/MessageViews';

afterEach(cleanup);

it('labels a Routine fire without offering to edit it', () => {
  const item = { kind: 'user', id: 'u1', ts: 1, text: 'Summarize the latest notes.' } as const;
  const view = render(<UserMessage sessionId="s1" item={item} />);
  expect(view.getByRole('button', { name: 'Edit and rerun message' })).toBeTruthy();
  view.rerender(<UserMessage sessionId="s1" item={{ ...item, queuedAs: 'queue', routine: { id: 'r1', name: 'Review notes' } }} />);
  expect(view.queryByText('Routine · Review notes')).not.toBeNull();
  expect(view.getByText('queue')).toBeTruthy();
  expect(view.queryByRole('button', { name: 'Edit and rerun message' })).toBeNull();
});
