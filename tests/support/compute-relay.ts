import { ACCOUNT_ASSERTION_HEADER, createAccountAssertion } from '../../relay/src/account';
import { computePath } from '../../relay/src/bot-compute-session';
import { issueAccessToken, issueChallenge, registerHostDevice } from '../../relay/src/devices';
import { generateIdentity, publicOf, sign, tokenProofPayload } from '../../src/shared/crypto';
import { computeBinding, lookupEnrollment } from '../../relay/src/compute-registry';
import { randomBytes } from 'node:crypto';
import { memStore } from '../fake-relay';

/** Local-only landing and relay state. Exercise the actual device proof and account verifier. */
export async function computeRelayFixture() {
  const store = memStore();
  const accountId = `vocs:${'A'.repeat(43)}`;
  const secret = crypto.randomUUID();
  const issued = new Map<string, { path: string; binding: string; until: number }>();
  const leases = { async renew(path: string, lease: string) {
    const grant = issued.get(lease);
    return grant?.path === path && grant.until > Date.now() ? { account: accountId, binding: grant.binding, until: grant.until } : null;
  } };
  async function desktop(name: string) {
    const identity = await generateIdentity();
    const { deviceId, hostToken } = await registerHostDevice(store, {
      accountId, name, platform: 'fixture', pub: publicOf(identity), deviceRouteSecret: secret,
    }, Date.now());
    const refresh = { accountId, deviceId, token: hostToken };
    const { challenge } = await issueChallenge(store, refresh, Date.now());
    const signature = await sign(identity, tokenProofPayload(deviceId, challenge));
    const { accessToken } = await issueAccessToken(store, { ...refresh, challenge, signature }, Date.now());
    return { deviceId, token: accessToken };
  }
  async function leg(device: Awaited<ReturnType<typeof desktop>>, target: string) {
    const path = computePath(device.deviceId, target);
    const assertion = await createAccountAssertion(accountId, 'GET', path, secret);
    const binding = await computeBinding(accountId, device.deviceId, (await lookupEnrollment(store, accountId, device.deviceId))!);
    const lease = randomBytes(32).toString('base64url');
    const until = Date.now() + 60000;
    issued.set(lease, { path, binding, until });
    const request = new Request(`https://fixture.invalid${path}`, { headers: { [ACCOUNT_ASSERTION_HEADER]: assertion,
      'x-vocs-compute': '1', 'x-vocs-compute-lease': lease, 'x-vocs-compute-binding': binding, 'x-vocs-compute-until': String(until) } });
    let emit = (_data: unknown): void => { throw new Error('Not connected'); };
    const received: number[][] = [];
    let closed = false;
    return {
      ...device, target, request, enabled: true, received,
      get closed() { return closed; },
      optedIn() { return !closed && this.enabled; },
      emit(data: unknown) { emit(data); },
      wire: {
        bufferedAmount: 0,
        listen(receive: (data: unknown) => void) { emit = receive; },
        send(bytes: Uint8Array) { received.push([...bytes]); },
        close() { closed = true; },
      },
    };
  }
  const pc = await desktop('controller');
  const host = await desktop('host');
  return { context: { store, accountId, secret: String(secret), leases }, left: await leg(pc, host.deviceId), right: await leg(host, pc.deviceId) };
}
