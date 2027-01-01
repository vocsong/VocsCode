/** @vitest-environment jsdom */
/** Settings → Harnesses lists New Session's choices with one next action, and keeps every runtime option. */
import { PI_SDK_COMPATIBLE_VERSION } from '../resources/pi/sdk-version.mjs';
import { lazy, StrictMode, Suspense } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { AppSettings, HarnessAvailability } from '../src/shared/types';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('../src/renderer/src/api', async (original) => ({ ...(await original<typeof import('../src/renderer/src/api')>()), invoke }));
import { HarnessesSection } from '../src/renderer/src/components/settings/HarnessesSection';
import { openHarnessRow } from '../src/renderer/src/components/setup/harness-row-request';
import { useStore } from '../src/renderer/src/store';

const settings = {
  binaries: {}, claude: { runtime: 'auto', useProviderKey: false }, codex: { runtime: 'auto' }, pi: { extraArgs: [], sdkPath: '/old/pi' }, acpAgents: [], providers: [], defaultModelByHarness: {}
} as unknown as AppSettings;
const pi = (compatible: boolean): HarnessAvailability => ({
  available: true, version: '0.85.1', authenticated: true,
  piSdk: compatible ? { compatible, required: PI_SDK_COMPATIBLE_VERSION, version: PI_SDK_COMPATIBLE_VERSION, source: 'app-runtime', path: '/runtime/pi-sdk' } : { compatible, required: PI_SDK_COMPATIBLE_VERSION, version: '0.80.0', source: 'settings', path: '/old/pi', configured: '/old/pi' }
});

beforeEach(() => {
  invoke.mockReset();
  useStore.setState({
    settings, modelCatalog: {}, availabilityError: null,
    availability: { pi: pi(false), claude: { available: true, authenticated: true, authMethod: 'subscription' }, codex: { available: false, detail: 'codex not found.' }, native: { available: true, authenticated: 'unknown' } }
  } as never);
});
afterEach(cleanup);

it('shows what each New Session choice still needs, with its one next action', () => {
  render(<HarnessesSection settings={settings} update={vi.fn()} />);
  const groups = screen.getAllByRole('group', { name: /^(SDK|CLI \/ RPC|ACP|Built-in)$/ });
  expect(groups.map((g) => within(g).getAllByRole('group').map((row) => row.getAttribute('aria-label')))).toEqual([
    ['Pi (SDK)', 'Claude Code (SDK)', 'Codex Exec (SDK)', 'Cursor (SDK)'],
    ['Pi (CLI / RPC)', 'Codex App Server (CLI / RPC)'],
    ['FreeHand (ACP)', 'Vocs Harness (ACP)', 'Google Antigravity (ACP)', 'ACP Agent (ACP)'],
  ]);
  const sdk = screen.getByRole('group', { name: 'Pi (SDK)' });
  expect(within(sdk).getByText('Needs install')).toBeTruthy();
  expect(within(sdk).getByText(new RegExp(String.raw`The Pi SDK path in Settings is version 0\.80\.0; this mode needs ${PI_SDK_COMPATIBLE_VERSION.replaceAll('.', '\\.')}`))).toBeTruthy();
  expect(within(sdk).getByRole('button', { name: `Install Pi SDK ${PI_SDK_COMPATIBLE_VERSION}` })).toBeTruthy();
  expect(within(screen.getByRole('group', { name: 'Claude Code (SDK)' })).getByText('Ready')).toBeTruthy();
  expect(within(screen.getByRole('group', { name: 'Codex App Server (CLI / RPC)' })).getByRole('button', { name: 'Install Codex App Server' })).toBeTruthy();
  // The CLI card's own install is fine; only the SDK card asks for the pinned SDK.
  expect(within(screen.getByRole('group', { name: 'Pi (CLI / RPC)' })).queryByRole('button', { name: /Install Pi SDK/ })).toBeNull();
});

it('installs the pinned SDK, clears the stale Settings path and rechecks', async () => {
  const refreshAvailability = vi.fn(async () => useStore.setState((s) => ({ availability: { ...s.availability, pi: pi(true) } })));
  useStore.setState({ refreshAvailability } as never);
  invoke.mockImplementation(async (channel: string, req?: { pi?: object }) => {
    if (channel === 'harness:install') return { ok: true, log: 'added 1 package' };
    if (channel === 'settings:update') return { ...settings, ...req };
    return undefined;
  });
  render(<HarnessesSection settings={settings} update={vi.fn()} />);
  fireEvent.click(within(screen.getByRole('group', { name: 'Pi (SDK)' })).getByRole('button', { name: `Install Pi SDK ${PI_SDK_COMPATIBLE_VERSION}` }));
  await waitFor(() => expect(within(screen.getByRole('group', { name: 'Pi (SDK)' })).getByText('Ready')).toBeTruthy());
  expect(invoke).toHaveBeenCalledWith('harness:install', { id: 'pi-sdk' });
  expect(invoke).toHaveBeenCalledWith('settings:update', { pi: { extraArgs: [], sdkPath: '' } });
  expect(refreshAvailability).toHaveBeenCalled();
});

it('keeps every runtime option under Advanced on the row it belongs to', () => {
  const update = vi.fn();
  render(<HarnessesSection settings={settings} update={update} />);
  const advanced = (row: string) => {
    const group = screen.getByRole('group', { name: row });
    fireEvent.click(within(group).getByRole('button', { name: 'Advanced' }));
    return group;
  };
  const claude = advanced('Claude Code (SDK)');
  expect(within(claude).getByRole('combobox', { name: /^Runtime/ })).toBeTruthy();
  expect(within(claude).getByText(/Pass the stored Anthropic API key/)).toBeTruthy();
  expect(within(claude).getByRole('textbox', { name: 'Claude path' })).toBeTruthy();
  expect(within(advanced('Codex App Server (CLI / RPC)')).getByRole('textbox', { name: /^Codex path/ })).toBeTruthy();
  const cli = advanced('Pi (CLI / RPC)');
  expect(within(cli).getByRole('textbox', { name: /^Pi path/ })).toBeTruthy();
  expect(within(cli).getByRole('textbox', { name: /^Extra Pi arguments/ })).toBeTruthy();
  const sdk = advanced('Pi (SDK)');
  fireEvent.change(within(sdk).getByRole('textbox', { name: 'Pi SDK path' }), { target: { value: '/new/pi' } });
  expect(update).toHaveBeenCalledWith({ pi: { extraArgs: [], sdkPath: '/new/pi' } });
  const acp = advanced('ACP Agent (ACP)');
  for (const name of [/^DeepSeek Harness \(dsh\) path/, /^npx path/, /^Gemini CLI path/]) expect(within(acp).getByRole('textbox', { name })).toBeTruthy();
  expect(within(advanced('Google Antigravity (ACP)')).getByRole('textbox', { name: 'Antigravity CLI (agy) path' })).toBeTruthy();
});

it('opens with the requested row expanded when New Session sends the user here', () => {
  vi.spyOn(useStore.getState(), 'setView').mockImplementation(() => undefined);
  openHarnessRow('pi-sdk');
  render(<HarnessesSection settings={settings} update={vi.fn()} />);
  const sdk = screen.getByRole('group', { name: 'Pi (SDK)' });
  expect(within(sdk).getByRole('button', { name: 'Advanced' }).getAttribute('aria-expanded')).toBe('true');
  expect((within(sdk).getByRole('textbox', { name: 'Pi SDK path' }) as HTMLInputElement).value).toBe('/old/pi');
});

it('keeps the requested row open when its first draw is thrown away, and only for that visit', async () => {
  vi.spyOn(useStore.getState(), 'setView').mockImplementation(() => undefined);
  openHarnessRow('pi-sdk');
  // As in the app: the page loads late, so React draws it in steps and starts over if the store changed meanwhile.
  let draws = 0;
  const ChangesTheStoreOnce = () => {
    if (!draws++) useStore.setState((s) => ({ availability: { ...s.availability, pi: pi(true) } }));
    return null;
  };
  const Page = lazy(async () => ({ default: () => <><HarnessesSection settings={settings} update={vi.fn()} /><ChangesTheStoreOnce /></> }));
  const visit = () => render(<Suspense><Page /></Suspense>);
  const advanced = () => within(screen.getByRole('group', { name: 'Pi (SDK)' })).getByRole('button', { name: 'Advanced' }).getAttribute('aria-expanded');
  await act(async () => { visit(); });
  expect(draws, 'the first draw was thrown away').toBeGreaterThan(1);
  expect(advanced()).toBe('true');
  cleanup();
  await act(async () => { visit(); });
  expect(advanced(), 'a later visit').toBe('false');
});

it('opens the requested row under React’s double effects in development, and only for that visit', () => {
  vi.spyOn(useStore.getState(), 'setView').mockImplementation(() => undefined);
  openHarnessRow('pi-sdk');
  const visit = () => {
    render(<StrictMode><HarnessesSection settings={settings} update={vi.fn()} /></StrictMode>);
    return within(screen.getByRole('group', { name: 'Pi (SDK)' })).getByRole('button', { name: 'Advanced' }).getAttribute('aria-expanded');
  };
  expect(visit()).toBe('true');
  cleanup();
  expect(visit(), 'a later visit').toBe('false');
});

it('keeps a Pi SDK path the user typed while the install ran, and reloads a catalog New Session had loaded', async () => {
  let finish: (v: { ok: boolean; log: string }) => void = () => undefined;
  const refreshModelCatalog = vi.fn(async () => ({ models: [], loading: false }));
  useStore.setState({ refreshAvailability: vi.fn(async () => undefined), refreshModelCatalog, modelCatalog: { 'pi-sdk': { models: [], loading: false, error: `The selected installation does not provide the supported Pi ${PI_SDK_COMPATIBLE_VERSION} SDK.` } } } as never);
  invoke.mockImplementation(async (channel: string) => channel === 'harness:install' ? new Promise((resolve) => { finish = resolve; }) : undefined);
  render(<HarnessesSection settings={settings} update={vi.fn()} />);
  fireEvent.click(within(screen.getByRole('group', { name: 'Pi (SDK)' })).getByRole('button', { name: `Install Pi SDK ${PI_SDK_COMPATIBLE_VERSION}` }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('harness:install', { id: 'pi-sdk' }));
  // Meanwhile the user points Settings at a different installation.
  useStore.setState({ settings: { ...settings, pi: { extraArgs: [], sdkPath: '/new/pi' } } } as never);
  finish({ ok: true, log: 'added 1 package' });
  await waitFor(() => expect(refreshModelCatalog).toHaveBeenCalledWith('pi', { piRuntime: 'sdk' }));
  expect(invoke).not.toHaveBeenCalledWith('settings:update', expect.anything());
});

it('reports an install whose stale path could not be cleared, and still rechecks', async () => {
  const refreshAvailability = vi.fn(async () => undefined);
  useStore.setState({ refreshAvailability } as never);
  invoke.mockImplementation(async (channel: string) => {
    if (channel === 'harness:install') return { ok: true, log: 'added 1 package' };
    if (channel === 'settings:update') throw new Error('disk full');
    return undefined;
  });
  render(<HarnessesSection settings={settings} update={vi.fn()} />);
  const sdk = screen.getByRole('group', { name: 'Pi (SDK)' });
  fireEvent.click(within(sdk).getByRole('button', { name: `Install Pi SDK ${PI_SDK_COMPATIBLE_VERSION}` }));
  expect((await within(sdk).findByRole('alert')).textContent).toMatch(/Installed, but the old Pi SDK path in Settings couldn’t be cleared.*disk full.*Clear it under Advanced/);
  expect(refreshAvailability).toHaveBeenCalled();
  // Recovery: once the write goes through, the same action clears the path and the alert.
  invoke.mockImplementation(async (channel: string, req?: { pi?: object }) => {
    if (channel === 'harness:install') return { ok: true, log: 'added 1 package' };
    if (channel === 'settings:update') return { ...settings, ...req };
    return undefined;
  });
  fireEvent.click(within(sdk).getByRole('button', { name: `Install Pi SDK ${PI_SDK_COMPATIBLE_VERSION}` }));
  await waitFor(() => expect(within(sdk).queryByRole('alert')).toBeNull());
  expect(invoke).toHaveBeenLastCalledWith('settings:update', { pi: { extraArgs: [], sdkPath: '' } });
  expect(useStore.getState().settings?.pi.sdkPath).toBe('');
});

it('reloads a catalog New Session loaded even when the fix itself invalidated it', async () => {
  let finish: (v: { ok: boolean; log: string }) => void = () => undefined;
  const refreshModelCatalog = vi.fn(async () => ({ models: [], loading: false }));
  useStore.setState({ refreshAvailability: vi.fn(async () => undefined), refreshModelCatalog, modelCatalog: { 'pi-sdk': { models: [], loading: false, error: 'stale' } } } as never);
  invoke.mockImplementation(async (channel: string, req?: { pi?: object }) => {
    if (channel === 'harness:install') return new Promise((resolve) => { finish = resolve; });
    if (channel === 'settings:update') return { ...settings, ...req };
    return undefined;
  });
  render(<HarnessesSection settings={settings} update={vi.fn()} />);
  fireEvent.click(within(screen.getByRole('group', { name: 'Pi (SDK)' })).getByRole('button', { name: `Install Pi SDK ${PI_SDK_COMPATIBLE_VERSION}` }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('harness:install', { id: 'pi-sdk' }));
  // Clearing the Pi SDK path invalidates the shared entry (host-slice) before the fix settles.
  useStore.setState({ modelCatalog: {} } as never);
  finish({ ok: true, log: '' });
  await waitFor(() => expect(refreshModelCatalog).toHaveBeenCalledWith('pi', { piRuntime: 'sdk' }));
});

it('offers a path fix, not an installer, when a pinned runtime is what fails', () => {
  const pinned = { ...settings, binaries: { codex: 'C:/missing/codex.exe' } } as AppSettings;
  useStore.setState({ settings: pinned } as never);
  render(<HarnessesSection settings={pinned} update={vi.fn()} />);
  const row = screen.getByRole('group', { name: 'Codex App Server (CLI / RPC)' });
  expect(within(row).queryByRole('button', { name: 'Install Codex App Server' })).toBeNull();
  fireEvent.click(within(row).getByRole('button', { name: 'Check the path' }));
  expect((within(row).getByRole('textbox', { name: /^Codex path/ }) as HTMLInputElement).value).toBe('C:/missing/codex.exe');
});
