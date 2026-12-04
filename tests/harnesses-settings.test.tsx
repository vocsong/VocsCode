/** @vitest-environment jsdom */
/** Settings → Harnesses lists New Session's choices with one next action, and keeps every runtime option. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  piSdk: compatible ? { compatible, required: '0.87.0', version: '0.87.0', source: 'app-runtime', path: '/runtime/pi-sdk' } : { compatible, required: '0.87.0', version: '0.80.0', source: 'settings', path: '/old/pi' }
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
    ['Google Antigravity (ACP)', 'ACP Agent (ACP)'],
    ['Vocs Code Native (Built-in)'],
  ]);
  const sdk = screen.getByRole('group', { name: 'Pi (SDK)' });
  expect(within(sdk).getByText('Needs install')).toBeTruthy();
  expect(within(sdk).getByText(/The Pi SDK path in Settings is version 0\.80\.0; this mode needs 0\.87\.0/)).toBeTruthy();
  expect(within(sdk).getByRole('button', { name: 'Install Pi SDK 0.87.0' })).toBeTruthy();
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
  fireEvent.click(within(screen.getByRole('group', { name: 'Pi (SDK)' })).getByRole('button', { name: 'Install Pi SDK 0.87.0' }));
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
