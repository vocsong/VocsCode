/** @vitest-environment jsdom */
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { AppSettings } from '../src/shared/types';
import { singlePaneLayout } from '../src/renderer/src/panes';
import { useStore } from '../src/renderer/src/store';
import { openSettings, peekRequestedSettingsSection } from '../src/renderer/src/settings-nav';
import { openHarnessRow, takeRequestedHarnessRow } from '../src/renderer/src/components/setup/harness-row-request';

const loading = vi.hoisted(() => {
  let resolve!: () => void;
  const gate = new Promise<void>((done) => { resolve = done; });
  return { gate, resolve };
});
vi.mock('../src/renderer/src/terminal/host', () => ({ createTerminal: vi.fn() }));
vi.mock('../src/renderer/src/components/SettingsView', async (original) => {
  await loading.gate;
  return original();
});
afterEach(() => { cleanup(); loading.resolve(); vi.unstubAllGlobals(); });

it('cleans up chat while loading a workspace view and discards abandoned deep links', async () => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  window.harness = { platform: 'win32', invoke: vi.fn(async () => undefined), on: vi.fn(() => () => undefined) };
  useStore.setState({ booted: true, boot: vi.fn(async () => undefined), view: 'chat', sidebarOpen: false,
    onboardingDismissed: true, layout: singlePaneLayout('visible-session'), sessions: [],
    settings: { theme: 'system', defaultHarness: 'claude', defaultPermissionMode: 'ask', notifications: true,
      goalDefaults: { autoContinue: false, maxIterations: 25 }, binaries: {}, providers: [], acpAgents: [],
      recentProjects: [], customShortcuts: {}, customBranchPrefixes: [],
    } as unknown as AppSettings,
  });
  const { App } = await import('../src/renderer/src/App');
  render(<App />);
  expect(useStore.getState().visibleSessionIds).toEqual(['visible-session']);
  await act(async () => openSettings('appearance'));
  expect(screen.getByText('Loading view…')).toBeTruthy();
  expect(useStore.getState().visibleSessionIds).toEqual([]);
  expect(screen.queryByTestId('session-panes')).toBeNull();
  await act(async () => useStore.getState().setView('chat'));
  expect(peekRequestedSettingsSection()).toBeNull();
  expect(useStore.getState().visibleSessionIds).toEqual(['visible-session']);
  await act(async () => openHarnessRow('claude'));
  expect(peekRequestedSettingsSection()).toBe('harnesses');
  await act(async () => useStore.getState().setView('chat'));
  expect(peekRequestedSettingsSection()).toBeNull();
  expect(takeRequestedHarnessRow()).toBeUndefined();
});
