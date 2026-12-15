import { expect, it } from 'vitest';
import { HARNESSES, closestPermissionMode, effortOptionsFor } from '../src/shared/harness-meta';
import { setupReadiness } from '../src/shared/setup-steps';
import { sharedSkillSupported } from '../src/shared/shared-skills';
import { CONTROL_HARNESSES } from '../src/shared/control';
import { createAdapter } from '../src/main/harness/registry';
import { makeTestHarnessContext } from './support/harness-context';
import { normalizeSettings } from '../src/main/settings';

it('retires Native without widening a restricted server or redirecting a saved selection', () => {
  expect(HARNESSES.map(h => h.id)).not.toContain('native');
  expect(CONTROL_HARNESSES).not.toContain('native');
  expect(() => createAdapter('native', makeTestHarnessContext({ sessionId: 's_old' }))).toThrow(/retired/);
  const settings = normalizeSettings({ defaultHarness: 'native', folderSessionDefaults: { root: { harness: 'native' } },
    mcpServers: [{ id: 'private', transport: 'stdio', command: 'private', harnesses: ['native'] }] });
  expect(settings.defaultHarness).toBe('native');
  expect(settings.folderSessionDefaults?.root?.harness).toBe('native');
  expect(settings.mcpServers[0]?.harnesses).toEqual(['native']);
});

it('offers both FreeHand commands and explicit Shared skills with host-managed MCP', () => {
  const harness = HARNESSES.find(h => h.id === 'freehand');
  expect(harness?.capabilities).toMatchObject({ mcp: 'client', slashCommands: 'listed' });
  expect(sharedSkillSupported('freehand')).toBe(true);
});

it('offers FreeHand as a distinct managed harness with only enforceable permission tiers', () => {
  const harness = HARNESSES.find(h => h.name === 'FreeHand');
  expect(harness?.id).toBe('freehand');
  expect(harness!.capabilities.permissionModes).toEqual(['plan', 'ask', 'full-auto']);
  expect(closestPermissionMode(harness!.id, 'auto')).toBe('ask');
  const input = { harness: harness!.id, name: 'FreeHand' };
  expect(setupReadiness({ ...input, availability: { available: false } }).next?.action).toMatchObject({ kind: 'install', id: 'freehand' });
  expect(setupReadiness({ ...input, availability: { available: true, authenticated: false } }).next?.action).toMatchObject({ kind: 'login', id: 'freehand' });
});

it('offers FreeHand model-specific reasoning effort without treating minimal as off', () => {
  const harness = HARNESSES.find(h => h.id === 'freehand')!;
  expect(harness.capabilities.effort).toBe(true);
  expect(effortOptionsFor(harness, undefined)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  expect(effortOptionsFor(harness, { supportedEfforts: ['medium', 'high'] })).toEqual(['medium', 'high']);
  expect(effortOptionsFor(harness, { supportedEfforts: [] })).toEqual([]);
});
