import { expect, it, vi } from 'vitest';
import { deviceKey } from '../relay/src/devices';
import { routeCompute } from '../relay/src/bot-compute-session';
import { computeRelayFixture } from './support/compute-relay';

it('routes only reciprocal, opted-in desktop sessions and stops on durable revocation', async () => {
  const { context, left, right } = await computeRelayFixture();
  expect(await routeCompute(context, left, right)).toBe(true);
  left.emit(Uint8Array.of(1));
  left.emit(Uint8Array.of(2));
  await vi.waitFor(() => expect(right.received).toEqual([[1], [2]]));
  await context.store.delete(deviceKey(context.accountId, right.deviceId));
  left.emit(Uint8Array.of(3));
  await vi.waitFor(() => expect(left.closed && right.closed).toBe(true));
  expect(right.received).toHaveLength(2);
});

it.each(['stalled', 'refused', 'substituted'] as const)('closes both idle legs on %s renewal without extending the old deadline', async mode => {
  const { context, left, right } = await computeRelayFixture();
  vi.useFakeTimers();
  try {
    const renew = vi.spyOn(context.leases, 'renew');
    expect(await routeCompute(context, left, right)).toBe(true);
    expect(renew).toHaveBeenCalledTimes(2);
    if (mode === 'stalled') renew.mockImplementationOnce(() => new Promise(() => {}));
    if (mode === 'refused') renew.mockResolvedValueOnce(null);
    if (mode === 'substituted') renew.mockResolvedValueOnce({ account: context.accountId, binding: 'wrong', until: Date.now() + 59000 });
    await vi.advanceTimersByTimeAsync(31000);
    expect(renew).toHaveBeenCalledTimes(4);
    expect(left.closed && right.closed).toBe(mode !== 'stalled');
    await vi.advanceTimersByTimeAsync(27000);
    expect(left.closed && right.closed).toBe(true);
  } finally { vi.useRealTimers(); }
});

it.each(['unverified', 'wrong-device', 'opt-out', 'wrong-account', 'wrong-route'] as const)('rejects %s before forwarding', async reason => {
  const { context, left, right } = await computeRelayFixture();
  if (reason === 'unverified') context.secret = 'wrong';
  if (reason === 'wrong-device') left.token = right.token;
  if (reason === 'opt-out') right.enabled = false;
  if (reason === 'wrong-account') context.accountId = `vocs:${'B'.repeat(42)}A`;
  if (reason === 'wrong-route') left.target = left.deviceId;
  expect(await routeCompute(context, left, right)).toBe(false);
  expect(left.closed && right.closed).toBe(true);
});
