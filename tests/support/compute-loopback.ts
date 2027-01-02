import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { ACCOUNT_ASSERTION_HEADER } from '../../relay/src/account';
import { computeIngress } from '../../relay/src/bot-compute-session';
import { computeSocket } from '../../src/main/bot-compute-socket';
import { frameLimit } from '../../src/shared/bot-compute-wire';
import { computeRelayFixture } from './compute-relay';

export async function loopbackCompute() {
  const { context, left, right } = await computeRelayFixture();
  const ingress = computeIngress(context);
  const frames: Buffer[] = [];
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: frameLimit });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  const origin = `ws://127.0.0.1:${address.port}`;
  async function leg(session: typeof left) {
    const accepted = once(server, 'connection');
    const path = new URL(session.request.url).pathname;
    const socket = new WebSocket(origin + path, { maxPayload: frameLimit, headers: { authorization: `Bearer ${session.token}` } });
    const wire = computeSocket(socket);
    const [[peer, req]] = await Promise.all([accepted, once(socket, 'open')]);
    const remote = peer as WebSocket;
    remote.on('message', bytes => frames.push(Buffer.from(bytes as Buffer)));
    // Emulate the trusted landing edge, never take the account assertion from the desktop.
    const request = new Request(`https://fixture.invalid${req.url}`, { headers: {
      authorization: req.headers.authorization, upgrade: req.headers.upgrade,
      [ACCOUNT_ASSERTION_HEADER]: session.request.headers.get(ACCOUNT_ASSERTION_HEADER) ?? '',
    } });
    const ready = ingress(request, computeSocket(remote), () => session.enabled && remote.readyState === WebSocket.OPEN);
    return { wire, ready };
  }
  return {
    bytes: () => Buffer.concat(frames),
    async connect() {
      const pc = await leg(left);
      const mac = await leg(right);
      if (!(await Promise.all([pc.ready, mac.ready])).every(Boolean)) throw new Error('Relay denied');
      return { pc: pc.wire, mac: mac.wire };
    },
    async close() {
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
