import { ACCOUNT_ASSERTION_HEADER, createAccountAssertion } from '../../relay/src/account';
import { computePath } from '../../relay/src/bot-compute-session';
import { issueAccessToken, issueChallenge, registerHostDevice } from '../../relay/src/devices';
import { generateIdentity, publicOf, sign, tokenProofPayload } from '../../src/shared/crypto';
import { memStore } from '../fake-relay';

/** Local-only landing and relay state. Exercise the actual device proof and account verifier. */
export async function computeRelayFixture() {
  const store = memStore();
  const accountId = `vocs:${'A'.repeat(43)}`;
  const secret = crypto.randomUUID();
  async function desktop(name: string) {
    const identity = await generateIdentity();
    const { deviceId, hostToken } = await registerHostDevice(store, {
      accountId, name, platform: 'fixture', pub: publicOf(identity),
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
    const request = new Request(`https://fixture.invalid${path}`, { headers: { [ACCOUNT_ASSERTION_HEADER]: assertion } });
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
  return { context: { store, accountId, secret: String(secret) }, left: await leg(pc, host.deviceId), right: await leg(host, pc.deviceId) };
}
