import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { z } from 'zod';
import { computeRequest, pairing, parseReply, type ComputeReply, type ComputeRequest } from '../shared/bot-compute';
import { ComputePeerPairing, identity, pairingFingerprint, verifyConfirmation } from './bot-compute';
import type { ComputeClient, ComputeDial, ComputeEndpoint } from './bot-compute-direct-ports';
import { channel } from './bot-compute-tls';
export { computeKey, computeKeyId } from './bot-compute-tls';

function requirePeer(condition: boolean) {
  if (!condition) throw new Error('Compute peer unavailable');
}

const hello = z.strictObject({ peer: pairing.shape.peer, peerNonce: pairing.shape.peerNonce });
const proof = z.string().length(88);

// Separate from job admission. A single-use stream and random request ID bind the
// minimal response without reflecting the project or disclosing any host metadata.
const lookup = z.strictObject({
  version: z.literal(1), kind: z.literal('lookupGrant'), id: z.uuidv4(),
  host: pairing.shape.host, peer: pairing.shape.peer,
  project: z.string().min(1).max(256).refine(value => value === value.trim()),
});
const result = z.strictObject({ version: z.literal(1), id: z.uuidv4(), grant: z.uuidv4().lowercase().nullable() });

export async function lookupComputeGrant(client: ComputeClient, host: string, project: string): Promise<string | undefined> {
  const query = lookup.parse({ version: 1, kind: 'lookupGrant', id: randomUUID(), host, peer: identity(client.key), project });
  requirePeer(await client.paired(host));
  const link = channel(await client.dial(), client.key, false);
  const timer = setTimeout(link.close, 30_000);
  try {
    requirePeer(await link.ready() === host && await client.paired(host));
    await link.send(query);
    const response = result.parse(await link.read());
    requirePeer(response.id === query.id && await client.paired(host));
    return response.grant ?? undefined;
  } finally { clearTimeout(timer); link.close(); }
}

/** Local action only. An address can discover a key, but cannot confirm it. */
export async function pairCompute(client: ComputeClient, expectedHost?: string) {
  const pending = new ComputePeerPairing(client.key);
  const link = channel(await client.dial(), client.key, false);
  const timer = setTimeout(link.close, 5 * 60_000);
  try {
    const host = await link.ready();
    requirePeer(expectedHost === undefined || host === expectedHost);
    await link.send(pending.begin(host));
    const pair = pairing.parse(await link.read());
    const fingerprint = pending.stage(pair);
    const compared = await client.compare({ ...pair }, fingerprint);
    await link.send(pending.confirm(pair, compared));
    const receipt = proof.parse(await link.read());
    verifyConfirmation(pair, host, receipt);
    await client.save(pair, receipt);
    return pair;
  } finally { clearTimeout(timer); link.close(); }
}

/** Re-dial and re-authenticate each time. Never silently retry an uncertain request. */
export async function requestCompute(client: ComputeClient, input: ComputeRequest, onReply: (reply: ComputeReply) => Promise<void>) {
  const request = computeRequest.parse(input);
  requirePeer(request.peer === identity(client.key) && await client.paired(request.host));
  const link = channel(await client.dial(), client.key, false);
  try {
    const host = await link.ready();
    requirePeer(host === request.host && await client.paired(host));
    await link.send(request);
    for (;;) {
      const frame = await link.read();
      if (frame === null) return;
      requirePeer(await client.paired(host));
      await onReply(parseReply(host, request, frame));
    }
  } finally { link.close(); }
}

/** Same server for TCP and an opaque relay Duplex. One transaction per stream. */
export async function serveCompute(stream: Duplex, endpoint: ComputeEndpoint) {
  if (!endpoint.enabled()) { stream.destroy(); return; }
  const link = channel(stream, endpoint.key, true);
  const timer = setTimeout(link.close, 5 * 60_000);
  try {
    const peer = await link.ready();
    const first = await link.read();
    const host = identity(endpoint.key);
    const active = () => endpoint.enabled() && !link.signal.aborted;
    const start = hello.safeParse(first);
    if (start.success) {
      requirePeer(active() && endpoint.pairingOpen() && start.data.peer === peer);
      const pair = await endpoint.begin(peer, start.data.peerNonce);
      requirePeer(pair.peer === peer && pair.host === host && pair.peerNonce === start.data.peerNonce);
      await link.send(pair);
      const fingerprint = pairingFingerprint(pair);
      const compared = await endpoint.compare({ ...pair }, fingerprint);
      const signature = proof.parse(await link.read());
      requirePeer(active() && endpoint.pairingOpen() && compared === fingerprint);
      await link.send(await endpoint.accept(pair, signature, compared));
      return;
    }
    const query = lookup.safeParse(first);
    if (query.success) {
      const { data } = query;
      requirePeer(data.host === host && data.peer === peer && await endpoint.paired(peer) && active());
      const grant = await endpoint.lookupGrant?.(peer, data.project);
      requirePeer(await endpoint.paired(peer) && active());
      await link.send(result.parse({ version: 1, id: data.id, grant: grant ?? null }));
      return;
    }
    const request = computeRequest.parse(first);
    requirePeer(request.peer === peer && request.host === host && await endpoint.paired(peer) && active());
    clearTimeout(timer);
    await endpoint.receive(peer, request, async reply => {
      requirePeer(await endpoint.paired(peer) && active());
      await link.send(parseReply(host, request, reply));
    }, link.signal);
    await link.send(null);
  } finally { clearTimeout(timer); link.close(); }
}

export function directDial(host: string, port: number): ComputeDial {
  return async () => {
    requirePeer(!!host.trim());
    const socket = createConnection({ host, port });
    const timeout = setTimeout(() => {
      socket.destroy(Object.assign(new Error('Compute connect timeout'), { code: 'ETIMEDOUT' }));
    }, 10_000);
    try { await once(socket, 'connect'); return socket; } finally { clearTimeout(timeout); }
  };
}

/** Bind only on explicit local opt-in; Integration calls close on disable. */
export async function listenCompute(endpoint: ComputeEndpoint, host: string, port: number, allowed?: (ip: string) => boolean) {
  requirePeer(endpoint.enabled() && !!host.trim());
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    if (allowed && !allowed(socket.remoteAddress ?? '')) { socket.destroy(); return; }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    void serveCompute(socket, endpoint).catch(() => socket.destroy());
  });
  server.maxConnections = 32;
  server.listen({ host, port });
  await once(server, 'listening');
  const address = server.address();
  const close = () => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  if (!address || typeof address === 'string' || !endpoint.enabled()) {
    close();
    throw new Error('Compute listener unavailable');
  }
  return { port: address.port, close };
}
