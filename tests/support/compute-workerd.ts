import { createHash, randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { ACCOUNT_ASSERTION_HEADER, createAccountAssertion } from '../../relay/src/account';
import { computeConnection } from '../../src/main/bot-compute-connection';
import { RelayClient } from '../../src/main/remote/relay-client';
import { enrollTokenContext, generateIdentity, openSealedToKey, publicOf, type SealedToKey } from '../../src/shared/crypto';
import { fixtureLogin } from './compute-login';
import { startLocalRelay } from './local-relay';

export async function computeWorkerd() {
  const relay = await startLocalRelay(true);
  const account = `vocs:${'A'.repeat(43)}`;
  const frames: Buffer[] = [];
  const auth = fixtureLogin();
  const cleanup: (() => void)[] = [auth.restore];
  async function desktop(name: string) {
    const identity = await generateIdentity();
    const nonce = randomBytes(32).toString('base64url');
    const hash = createHash('sha256').update(nonce).digest('hex');
    const path = '/v1/owner/enroll-grant';
    const grant = await fetch(relay.origin + path, { method: 'POST', headers: { authorization: `Bearer ${relay.enrollToken}`,
      'content-type': 'application/json', [ACCOUNT_ASSERTION_HEADER]: await createAccountAssertion(account, 'POST', path, relay.accountAssertionSecret) }, body: JSON.stringify({ nonceHash: hash }) });
    if (!grant.ok) throw Error(`Local grant ${grant.status}`);
    await grant.arrayBuffer();
    const response = await fetch(`${relay.origin}/v1/enroll/redeem`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nonce, name, platform: 'fixture', hostPub: publicOf(identity) }) });
    const { hostDeviceId: deviceId, sealedToken } = await response.json() as { hostDeviceId: string; sealedToken: SealedToKey };
    const deviceToken = await openSealedToKey(identity.enc, sealedToken, enrollTokenContext(hash, deviceId));
    const creds = { deviceId, deviceToken, identity, relayUrl: relay.origin };
    const client = new RelayClient({ getCreds: () => creds, onCredentialRejected: async () => {} });
    const { login } = await auth.desktop({ ...creds, relayUrl: 'https://code.vocs.io' });
    cleanup.push(login.close);
    const transport = { async computeAccess() {
      const token = await client.accessToken();
      return { origin: 'https://code.vocs.io', deviceId, token, current: () => !!creds.deviceToken };
    } };
    return { deviceId, client, login, transport, creds: { ...creds, relayUrl: 'https://code.vocs.io' } };
  }
  try {
    const pc = await desktop('pc');
    const mac = await desktop('mac');
    // Verify the exact URL and enrolled signature before substituting the loopback destination.
    function landing(subject?: string, short = false) {
      return async (url: string, options: WebSocket.ClientOptions) => {
        const path = new URL(url).pathname;
        if (url !== `wss://code.vocs.io${path}`) throw Error('Unexpected destination');
        const input = options.headers as Record<string, string>;
        auth.check(path, input);
        const headers: Record<string, string> = { authorization: input.authorization!, 'x-vocs-compute': input['x-vocs-compute']! };
        if (subject) headers[ACCOUNT_ASSERTION_HEADER] = await createAccountAssertion(subject, 'GET', path, relay.accountAssertionSecret);
        if (short) headers['x-test-short'] = '1';
        const socket = new WebSocket(relay.origin.replace('http:', 'ws:') + path, { ...options, headers });
        socket.on('message', (data, binary) => { if (binary) frames.push(Buffer.from(data as Buffer)); });
        return socket;
      };
    }
    const controller = computeConnection(pc.transport, mac.deviceId, () => true, pc.login, landing(account));
    const host = computeConnection(mac.transport, pc.deviceId, () => true, mac.login, landing(account));
    return { host, controller, relay, auth, account, enrollments: [pc.creds, mac.creds], bytes: () => Buffer.concat(frames),
      expiring: computeConnection(pc.transport, mac.deviceId, () => true, pc.login, landing(account, true)),
      unsigned: computeConnection(pc.transport, mac.deviceId, () => true, pc.login, landing()),
      foreign: computeConnection(pc.transport, mac.deviceId, () => true, pc.login, landing(`vocs:${'B'.repeat(42)}A`)),
      revoke: () => mac.client.fetch('/v1/devices/revoke-all', { method: 'POST' }),
      async close() { host.close(); controller.close(); cleanup.forEach(fn => fn()); await relay.stop(); } };
  } catch (error) { cleanup.forEach(fn => fn()); await relay.stop(); throw error; }
}
