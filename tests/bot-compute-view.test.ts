import { expect, it } from 'vitest';
import { pairingState } from '../src/renderer/src/components/bots/BotCompute';

it('never treats hosting alone or an expired window as consent to pair', () => {
  const pairing = { role: 'host' as const, id: 'pending', fingerprint: 'compare', confirmed: false };
  const host = { hosting: true, pairing, pairingWindowExpiresAt: 100 };
  expect(pairingState({ hosting: true, pairing }, 10).pairing).toBeUndefined();
  expect(pairingState(host, 99).pairing).toBe(pairing);
  expect(pairingState(host, 100).pairing).toBeUndefined();
  expect(pairingState({ ...host, hosting: false }, 10).pairing).toBeUndefined();
  const controller = { ...pairing, role: 'controller' as const };
  expect(pairingState({ hosting: false, pairing: controller }, 100).pairing).toBe(controller);
});
