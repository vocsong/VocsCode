import { expect, it } from 'vitest';
import { HARNESSES, closestPermissionMode } from '../src/shared/harness-meta';
import { setupReadiness } from '../src/shared/setup-steps';

it('offers FreeHand as a distinct managed harness with only enforceable permission tiers', () => {
  const harness = HARNESSES.find(h => h.name === 'FreeHand');
  expect(harness?.id).toBe('freehand');
  expect(harness!.capabilities.permissionModes).toEqual(['plan', 'ask', 'full-auto']);
  expect(closestPermissionMode(harness!.id, 'auto')).toBe('ask');
  const input = { harness: harness!.id, name: 'FreeHand' };
  expect(setupReadiness({ ...input, availability: { available: false } }).next?.action).toMatchObject({ kind: 'install', id: 'freehand' });
  expect(setupReadiness({ ...input, availability: { available: true, authenticated: false } }).next?.action).toMatchObject({ kind: 'login', id: 'freehand' });
});
