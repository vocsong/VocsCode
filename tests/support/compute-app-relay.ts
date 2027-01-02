import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { ACCOUNT_ASSERTION_HEADER, createAccountAssertion } from '../../relay/src/account';
import { computeWorkerd } from './compute-workerd';

export async function appRelay() {
  const fixture = await computeWorkerd();
  const { relay, auth, account, enrollments } = fixture;
  const seeds = enrollments.map(() => randomUUID());
  const unused = new Map(enrollments.map((host, i) => [String(seeds[i]), host]));
  const frames: Buffer[] = [];
  let admitted = 0;
  const server = createServer(async (req, res) => {
    try {
      if (req.url === '/seed') {
        const key = req.headers.authorization ?? '';
        const host = unused.get(key);
        unused.delete(key);
        res.writeHead(host ? 200 : 404); res.end(JSON.stringify(host)); return;
      }
      let body = '';
      for await (const part of req) body += part;
      if (req.url === '/consent') {
        const host = enrollments.find(h => h.deviceId === new URL(body).searchParams.get('device'));
        if (!host) throw Error('Unknown computer');
        await auth.approve(host, body); res.end(); return;
      }
      if (!req.url?.startsWith('/compute/')) throw Error('Unknown request');
      const response = await fetch(`https://auth.vocs.io${req.url}`, { method: 'POST', body, credentials: 'omit', redirect: 'error' });
      res.writeHead(response.status, { 'content-type': 'application/json' }); res.end(await response.text());
    } catch { res.writeHead(403); res.end(); }
  });
  server.on('upgrade', async (req, client, head) => {
    client.on('error', () => client.destroy());
    try {
      const path = req.url!;
      auth.check(path, req.headers as Record<string, string>);
      const headers = { authorization: req.headers.authorization!, upgrade: 'websocket', connection: 'Upgrade',
        'sec-websocket-key': req.headers['sec-websocket-key']!, 'sec-websocket-version': '13', 'x-vocs-compute': req.headers['x-vocs-compute']!,
        [ACCOUNT_ASSERTION_HEADER]: await createAccountAssertion(account, 'GET', path, relay.accountAssertionSecret) };
      const upstream = request(relay.origin + path, { headers });
      upstream.on('error', () => client.destroy());
      upstream.on('response', res => { res.resume(); client.destroy(); });
      upstream.on('upgrade', (res, socket, bytes) => {
        admitted++;
        socket.on('error', () => client.destroy());
        client.on('close', () => socket.destroy());
        socket.on('close', () => client.destroy());
        client.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${res.headers['sec-websocket-accept']}\r\n\r\n`);
        if (head.length) socket.write(head);
        if (bytes.length) client.write(bytes);
        socket.on('data', chunk => frames.push(Buffer.from(chunk)));
        socket.pipe(client).pipe(socket);
      });
      upstream.end();
    } catch { client.destroy(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('No port');
  return { env: (i: number) => ({ COMPUTE_FIXTURE: `http://127.0.0.1:${address.port}`, COMPUTE_LOCAL_RELAY: relay.origin,
    COMPUTE_SEED: seeds[i]!, VOCS_CODE_COMPUTE_RELAY: '1', VOCS_CODE_RELAY_URL: 'https://code.vocs.io' }),
    get admitted() { return admitted; }, bytes: () => Buffer.concat(frames),
    async close() { server.close(); server.closeAllConnections(); await fixture.close(); } };
}
