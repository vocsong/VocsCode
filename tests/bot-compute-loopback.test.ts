import { once } from 'node:events';
import { expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { computeRendezvous } from '../relay/src/bot-compute-session';
import { relayStream } from '../src/main/bot-compute-relay';
import { computeSocket } from '../src/main/bot-compute-socket';
import { frameLimit } from '../src/shared/bot-compute-wire';
import { computeRelayFixture } from './support/compute-relay';

it('binds a fresh loopback WebSocket pair and closes both carriers on live opt-out', async () => {
  const { context, left, right } = await computeRelayFixture();
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: frameLimit });
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture port');
    const connect = async () => {
      const accepted = once(server, 'connection');
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}`, { maxPayload: frameLimit });
      const stream = relayStream(computeSocket(socket));
      const [[peer]] = await Promise.all([accepted, once(socket, 'open')]);
      return { stream, wire: computeSocket(peer as WebSocket) };
    };
    const pc = await connect();
    const host = await connect();
    const controller = { ...left, wire: pc.wire };
    const join = computeRendezvous(context);
    expect(await Promise.all([join(controller), join({ ...right, wire: host.wire })])).toEqual([true, true]);
    const delivered = once(host.stream, 'data');
    pc.stream.write(Buffer.from([1, 2, 3]));
    expect((await delivered)[0]).toEqual(Buffer.from([1, 2, 3]));
    const closed = Promise.all([once(host.stream, 'close'), once(pc.stream, 'close')]);
    controller.enabled = false;
    pc.stream.write(Buffer.from([4]));
    await closed;
    expect(host.stream.readableLength).toBe(0);
  } finally {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
