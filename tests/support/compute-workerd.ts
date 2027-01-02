import { createHash, randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { ACCOUNT_ASSERTION_HEADER, createAccountAssertion } from '../../relay/src/account';
import { computeConnection } from '../../src/main/bot-compute-connection';
import { RelayClient } from '../../src/main/remote/relay-client';
import { enrollTokenContext, generateIdentity, openSealedToKey, publicOf, type SealedToKey } from '../../src/shared/crypto';
import { startLocalRelay } from './local-relay';

export async function computeWorkerd() {
  const relay = await startLocalRelay(true);
  const account = `vocs:${'A'.repeat(43)}`;
  const frames: Buffer[] = [];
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
    return { deviceId, client: new RelayClient({ getCreds: () => creds, onCredentialRejected: async () => {} }) };
  }
  try {
    const pc = await desktop('pc');
    const mac = await desktop('mac');
    // The separate landing Worker alone is simulated. No device can mint this header in production.
    function landing(subject: string) {
      return async (url: string, options: WebSocket.ClientOptions) => {
        const assertion = await createAccountAssertion(subject, 'GET', new URL(url).pathname, relay.accountAssertionSecret);
        const socket = new WebSocket(url, { ...options, headers: { ...options.headers, [ACCOUNT_ASSERTION_HEADER]: assertion } });
        socket.on('message', (data, binary) => { if (binary) frames.push(Buffer.from(data as Buffer)); });
        return socket;
      };
    }
    const controller = computeConnection(pc.client, mac.deviceId, () => true, landing(account));
    const host = computeConnection(mac.client, pc.deviceId, () => true, landing(account));
    return { host, controller, bytes: () => Buffer.concat(frames),
      unsigned: computeConnection(pc.client, mac.deviceId, () => true),
      foreign: computeConnection(pc.client, mac.deviceId, () => true, landing(`vocs:${'B'.repeat(42)}A`)),
      revoke: () => mac.client.fetch('/v1/devices/revoke-all', { method: 'POST' }),
      async close() { host.close(); controller.close(); await relay.stop(); } };
  } catch (error) { await relay.stop(); throw error; }
}
