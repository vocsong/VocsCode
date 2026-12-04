// Accessibility semantics for the shared primitives: modal focus management, toast live regions
// and dropdown menu ARIA plus keyboard navigation.
/** @vitest-environment jsdom */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { NotificationBannerPayload } from '../src/shared/notification-banners';

// Stub the preload bridge before any renderer module runs.
const invokeMock = vi.fn().mockResolvedValue({});
(window as unknown as { harness: unknown }).harness = {
  platform: 'win32',
  invoke: invokeMock,
  on: vi.fn().mockReturnValue(() => undefined),
};
vi.mock('../src/renderer/src/terminal/host', () => ({ createTerminal: vi.fn().mockResolvedValue(null) }));

import { useState } from 'react';
import { Dropdown, MenuItem, Modal } from '../src/renderer/src/components/ui';
import { Toasts } from '../src/renderer/src/App';
import { useStore } from '../src/renderer/src/store';

afterEach(() => {
  cleanup();
  useStore.setState({ toasts: [] });
  vi.clearAllMocks();
});

function ModalHarness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open dialog
      </button>
      {open && (
        <Modal title="Restore" onClose={() => setOpen(false)}>
          <button type="button">Inside</button>
        </Modal>
      )}
    </>
  );
}

function DropdownHarness() {
  return (
    <Dropdown trigger={() => <button type="button">Open menu</button>}>
      {(close) => (
        <>
          <MenuItem onClick={close}>First</MenuItem>
          <MenuItem disabled>Disabled</MenuItem>
          <MenuItem onClick={close}>Last</MenuItem>
        </>
      )}
    </Dropdown>
  );
}

describe('Modal accessibility', () => {
  it('moves focus into the dialog and labels it by the title', () => {
    render(
      <Modal title="Rename session" onClose={() => {}}>
        <button type="button">First</button>
        <button type="button">Last</button>
      </Modal>
    );
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const labelledBy = dialog.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy!)?.textContent).toBe('Rename session');
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(screen.getByLabelText('Close'));
  });

  it('traps Tab between the first and last focusable elements', () => {
    render(
      <Modal title="Trap" onClose={() => {}}>
        <button type="button">Alpha</button>
        <button type="button">Omega</button>
      </Modal>
    );
    const close = screen.getByLabelText('Close');
    const omega = screen.getByText('Omega');

    omega.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(close);

    close.focus();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(omega);
  });

  it('leaves an autoFocus child focused instead of stealing it', () => {
    render(
      <Modal title="Confirm" onClose={() => {}} footer={<button type="button" autoFocus>Confirm</button>}>
        <button type="button">Body</button>
      </Modal>
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Confirm' }));
  });

  it('restores focus to the trigger when the dialog unmounts', () => {
    render(<ModalHarness />);
    const trigger = screen.getByText('Open dialog');
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog')).toBeTruthy();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe('Toast announcements', () => {
  let receive: ((payload: NotificationBannerPayload) => void) | undefined;
  beforeAll(async () => {
    const bridge = vi.mocked(window.harness.on);
    invokeMock.mockImplementation(async (channel: string) => channel === 'sessions:list' ? [] : {});
    try {
      await useStore.getState().boot();
      receive = bridge.mock.calls.find(([channel]) => channel === 'push:notificationBanner')?.[1];
    } finally {
      invokeMock.mockResolvedValue({});
    }
  });

  it('mounts a persistent polite banner region without nested live regions', () => {
    render(<Toasts />);
    const region = screen.getByRole('region', { name: 'In-app notifications' });
    expect(region.getAttribute('aria-live'), 'banner region is polite before any notification').toBe('polite');
    expect(region.getAttribute('aria-atomic')).toBe('false');
    expect(region.textContent).toBe('');

    act(() => {
      receive?.({ sessionId: 'session-1', title: 'Build report', body: 'Approval needed', event: 'approval' });
      receive?.({ sessionId: 'session-1', title: 'Build report', body: 'Turn failed', event: 'turnFailed' });
    });
    expect(screen.getByRole('region', { name: 'In-app notifications' })).toBe(region);
    expect(region.contains(screen.getByText('Approval needed'))).toBe(true);
    expect(region.querySelector('[role="status"], [role="alert"], [aria-live]')).toBeNull();
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Turn failed');
    expect(region.contains(alert)).toBe(false);
  });

  it('keeps a focused banner past its deadline and dismisses it after focus leaves', () => {
    vi.useFakeTimers();
    try {
      render(<><button type="button">Outside</button><Toasts /></>);
      act(() => receive?.({ sessionId: 'session-1', title: 'Build report', body: 'Done', event: 'turnCompleted' }));
      const close = screen.getByRole('button', { name: 'Dismiss notification' });
      act(() => close.focus());
      act(() => { vi.advanceTimersByTime(11_000); });
      expect(screen.queryByRole('button', { name: 'Dismiss notification' }), 'focused banner survives its deadline').toBe(close);
      expect(document.activeElement).toBe(close);
      act(() => screen.getByRole('button', { name: 'Outside' }).focus());
      act(() => { vi.advanceTimersByTime(10_000); });
      expect(screen.queryByRole('button', { name: 'Dismiss notification' })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a focused banner past its deadline when the window blurs', () => {
    vi.useFakeTimers();
    try {
      render(<><button type="button">Outside</button><Toasts /></>);
      act(() => receive?.({ sessionId: 'session-1', title: 'Build report', body: 'Done', event: 'turnCompleted' }));
      const close = screen.getByRole('button', { name: 'Dismiss notification' });
      act(() => close.focus());
      // Window deactivation sends focusout without changing the document's active element.
      fireEvent.focusOut(close, { relatedTarget: null });
      expect(document.activeElement).toBe(close);
      act(() => { vi.advanceTimersByTime(11_000); });
      expect(screen.queryByRole('button', { name: 'Dismiss notification' }), 'banner survives window blur').toBe(close);
      expect(document.activeElement).toBe(close);
      act(() => screen.getByRole('button', { name: 'Outside' }).focus());
      act(() => { vi.advanceTimersByTime(6000); });
      expect(screen.queryByRole('button', { name: 'Dismiss notification' })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a hovered banner after focus leaves, until the pointer also leaves', () => {
    vi.useFakeTimers();
    try {
      render(<><button type="button">Outside</button><Toasts /></>);
      act(() => receive?.({ sessionId: 'session-1', title: 'Build report', body: 'Approval needed', event: 'approval' }));
      const region = screen.getByRole('region', { name: 'In-app notifications' });
      const open = screen.getByRole('button', { name: /Build report.*Approval needed/ });
      expect(region.contains(open)).toBe(true);
      act(() => open.focus());
      fireEvent.mouseEnter(open);
      const outside = screen.getByRole('button', { name: 'Outside' });
      act(() => outside.focus());
      act(() => { vi.advanceTimersByTime(11_000); });
      expect(region.contains(open)).toBe(true);
      fireEvent.mouseLeave(open);
      act(() => { vi.advanceTimersByTime(10_000); });
      expect(region.contains(open)).toBe(false);
      expect(document.activeElement).toBe(outside);
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores previous focus when the close button dismisses a banner', () => {
    render(<><button type="button">Outside</button><Toasts /></>);
    act(() => receive?.({ sessionId: 'session-1', title: 'Build report', body: 'Done' }));
    const outside = screen.getByRole('button', { name: 'Outside' });
    const close = screen.getByRole('button', { name: 'Dismiss notification' });
    act(() => {
      outside.focus();
      close.focus();
    });
    fireEvent.click(close);
    expect(document.activeElement).toBe(outside);
    expect(screen.queryByRole('button', { name: 'Dismiss notification' })).toBeNull();
  });

  it('opens the target session when a pushed banner is selected', () => {
    const original = useStore.getState().setActive;
    const open = vi.fn().mockResolvedValue(undefined);
    useStore.setState({ setActive: open });
    vi.useFakeTimers();
    try {
      render(<><main className="main" /><button type="button">Outside</button><Toasts /></>);
      act(() => receive?.({ sessionId: 'session-1', title: 'Build report', body: 'Ready for review' }));
      const bannerButton = screen.getByRole('button', { name: /Build report.*Ready for review/ });
      act(() => bannerButton.focus());
      fireEvent.click(bannerButton);
      const main = screen.getByRole('main');
      expect(document.activeElement).toBe(main);
      act(() => screen.getByRole('button', { name: 'Outside' }).focus());
      expect(main.hasAttribute('tabindex')).toBe(false);
      expect(open).toHaveBeenCalledExactlyOnceWith('session-1');
      expect(screen.queryByText('Ready for review')).toBeNull();

      act(() => {
        useStore.getState().toast('Ordinary toast');
        for (const [index, event] of (['approval', 'turnCompleted', 'turnFailed', 'question', undefined] as const).entries()) {
          receive?.({ sessionId: 'session-1', title: 'Build report', body: `Update ${index}`, event });
        }
      });
      expect(screen.getAllByRole('button', { name: 'Dismiss notification' })).toHaveLength(4);
      expect(screen.queryByText('Update 0')).toBeNull();
      expect(screen.getByText('Ordinary toast')).toBeTruthy();
      expect(screen.getByRole('alert').textContent).toContain('Update 2');
      act(() => { vi.advanceTimersByTime(5999); });
      expect(screen.getAllByRole('button', { name: 'Dismiss notification' })).toHaveLength(4);
      act(() => { vi.advanceTimersByTime(1); });
      expect(screen.queryByText('Update 1')).toBeNull();
      act(() => { vi.advanceTimersByTime(3999); });
      expect(screen.getAllByRole('button', { name: 'Dismiss notification' })).toHaveLength(3);
      act(() => { vi.advanceTimersByTime(1); });
      expect(screen.queryAllByRole('button', { name: 'Dismiss notification' })).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      useStore.setState({ setActive: original });
      invokeMock.mockResolvedValue({});
    }
  });
  it('uses a polite status stack and assertive error toasts', () => {
    useStore.setState({
      toasts: [
        { id: 'e', kind: 'error', text: 'Something failed' },
        { id: 's', kind: 'success', text: 'Saved' },
      ],
    });
    const { container } = render(<Toasts />);
    const stack = container.querySelector('.toasts') as HTMLElement;
    expect(stack.getAttribute('role')).toBe('status');
    expect(stack.getAttribute('aria-live')).toBe('polite');
    expect(stack.getAttribute('aria-atomic')).toBe('false');

    const error = container.querySelector('.toast-error') as HTMLElement;
    const success = container.querySelector('.toast-success') as HTMLElement;
    expect(error.getAttribute('role')).toBe('alert');
    expect(success.getAttribute('role')).toBe('status');
  });
});

describe('Dropdown menu accessibility', () => {
  it('marks the trigger and focuses the first item on open', () => {
    render(<DropdownHarness />);
    const trigger = screen.getByText('Open menu');
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'First' }));

    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('moves focus with arrows and Home/End, skipping disabled items', () => {
    render(<DropdownHarness />);
    fireEvent.click(screen.getByText('Open menu'));
    const first = screen.getByRole('menuitem', { name: 'First' });
    const last = screen.getByRole('menuitem', { name: 'Last' });

    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(document, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(document, { key: 'Home' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(document, { key: 'End' });
    expect(document.activeElement).toBe(last);
  });

  it('closes on Escape and returns focus to the trigger', () => {
    render(<DropdownHarness />);
    const trigger = screen.getByText('Open menu');
    fireEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeTruthy();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('only gives MenuItem the menuitem role inside a dropdown menu', () => {
    const { container } = render(<MenuItem>Standalone</MenuItem>);
    expect(container.querySelector('.menu-item')?.getAttribute('role')).toBeNull();
  });
});
