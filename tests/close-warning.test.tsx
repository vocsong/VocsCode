/** @vitest-environment jsdom */
/** The question before closing, and the notice while the app waits to close, as the window shows them. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CloseState, CloseWork } from '../src/shared/closing';

const { invoke } = vi.hoisted(() => {
  const invoke = vi.fn(async () => undefined);
  (globalThis as unknown as { window: { harness: unknown } }).window.harness = { platform: 'win32', invoke, on: () => () => undefined };
  return { invoke };
});

import { CloseWarning } from '../src/renderer/src/components/CloseWarning';
import { useStore } from '../src/renderer/src/store';

const work = (title: string, state: CloseWork['state'] = 'working'): CloseWork => ({ id: title, kind: 'job', title, state });
const show = (closing: CloseState | null) => act(() => { useStore.setState({ closing }); });
const button = (name: string) => screen.getByRole('button', { name });

afterEach(() => {
  cleanup();
  useStore.setState({ closing: null });
  invoke.mockClear();
});

describe('the question', () => {
  it('is a described dialog that says what stops, with staying open as its focus', () => {
    render(<CloseWarning />);
    show({ id: 4, phase: 'asking', work: ['Fix login', 'Speed up search', 'Tidy docs', 'New icon'].map((title) => work(title)) });
    const dialog = screen.getByRole('dialog', { name: 'Close Vocs Code?' });
    expect(document.getElementById(dialog.getAttribute('aria-describedby')!)?.textContent).toContain('4 jobs are still working. If you close now, they stop and can continue next time.');
    expect(screen.getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Fix login', 'Speed up search', 'Tidy docs', 'and 1 more']);
    expect(document.activeElement).toBe(button('Keep it open'));
    expect(invoke).toHaveBeenCalledWith('closing:shown', { id: 4 });
  });

  it.each([['Keep it open', 'keep'], ['Close when it is done', 'wait'], ['Close anyway', 'close'], ['Dismiss', 'keep']])('answers with “%s”', (name, choice) => {
    render(<CloseWarning />);
    show({ id: 7, phase: 'asking', work: [work('Fix login')] });
    fireEvent.click(button(name));
    expect(invoke).toHaveBeenCalledWith('closing:answer', { id: 7, choice });
  });

  it('stays open on Escape', () => {
    render(<CloseWarning />);
    show({ id: 7, phase: 'asking', work: [work('Fix login')] });
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(invoke).toHaveBeenCalledWith('closing:answer', { id: 7, choice: 'keep' });
  });

  it('says what needs the user when it asks again', () => {
    render(<CloseWarning />);
    show({ id: 8, phase: 'asking', again: true, work: [work('Fix login', 'needs-you')] });
    expect(screen.getByRole('dialog', { name: 'Still close Vocs Code?' }).textContent).toContain('“Fix login” needs your answer before it can finish.');
  });

  it('has nothing to wait for once everything is done', () => {
    render(<CloseWarning />);
    show({ id: 9, phase: 'asking', work: [] });
    expect(screen.queryByRole('button', { name: /Close when/ })).toBeNull();
    fireEvent.click(button('Close'));
    expect(invoke).toHaveBeenCalledWith('closing:answer', { id: 9, choice: 'close' });
  });
});

describe('waiting to close', () => {
  it('says so in a status that was there before, and can be called off', () => {
    render(<CloseWarning />);
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('');
    show({ id: 2, phase: 'waiting', work: [work('Fix login'), work('Speed up search', 'needs-you')] });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(status.textContent).toContain('Vocs Code closes when 2 jobs are done: “Fix login” and “Speed up search”.');
    expect(status.textContent).toContain('“Speed up search” needs your answer before it can finish.');
    fireEvent.click(button('Keep it open'));
    expect(invoke).toHaveBeenCalledWith('closing:answer', { id: 2, choice: 'keep' });
  });
});
