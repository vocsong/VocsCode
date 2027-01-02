import { randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createDeviceId } from '../relay/src/account';
import { generateIdentity } from '../src/shared/crypto';
import { computeRouteAccount } from '../src/shared/compute-host-id';
import { fixtureLogin } from './support/compute-login';

it('binds consent to the enrollment, serializes restart rotation and invalidates lost refreshes', async () => {
  const account = `vocs:${randomBytes(32).toString('base64url')}`;
  const key = randomBytes(32).toString('base64url');
  const deviceId = await createDeviceId('h', account, key);
  const target = await createDeviceId('h', account, key);
  const path = `/v1/compute/${deviceId}/${target}`;
  expect(computeRouteAccount(deviceId, target)).toBe(account);
  for (const wrong of [target.slice(0, -1) + 'B', target.replace('.', '%2E'), deviceId, await createDeviceId('w', account, key),
    await createDeviceId('h', `vocs:${randomBytes(32).toString('base64url')}`, key)]) expect(computeRouteAccount(deviceId, wrong)).toBeNull();
  const auth = fixtureLogin();
  try {
    const disconnect = vi.fn();
    const desktop = await auth.desktop({ identity: await generateIdentity(), relayUrl: 'https://code.vocs.io', deviceId, deviceToken: randomBytes(32).toString('base64url') }, disconnect);
    const first = await desktop.login.headers(path);
    auth.check(path, first);
    expect(await desktop.store.get()).not.toContain(first['x-vocs-compute-access']);
    desktop.login.close();
    const resumed = desktop.reopen();
    const proofs = await Promise.all([resumed.headers(path), resumed.headers(path)]);
    proofs.forEach(proof => auth.check(path, proof));
    expect(auth.stats.rotations).toBe(1);
    expect(proofs[0]).not.toEqual(proofs[1]);
    resumed.close();
    auth.stats.lost = true;
    disconnect.mockClear();
    const lost = desktop.reopen();
    await expect(lost.headers(path)).rejects.toThrow();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(await desktop.store.get()).toBeUndefined();
    expect(auth.stats.revoked).toBe(1);
    await expect(lost.headers(path)).rejects.toThrow();
    expect(auth.stats.rotations).toBe(2);
  } finally { auth.restore(); }
});
