import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { ComputeHost, identity } from '../src/main/bot-compute';
import { lookupComputeGrant, directDial, listenCompute, pairCompute, requestCompute, computeKey, computeKeyId } from '../src/main/bot-compute-direct';
import type { ComputeClient, ComputeEndpoint } from '../src/main/bot-compute-direct-ports';

it('pairs offline with two confirmations, reconnects and refuses substituted identities and opt-out', async () => {
  let secret: string | undefined;
  const store = { secureStorageAvailable: true, has: () => !!secret, get: async () => secret,
    set: async (id: string, value: string) => { expect(id).toBe(computeKeyId); secret = value; } };
  const key = await computeKey(store);
  const host = identity(key);
  expect(identity(await computeKey(store))).toBe(host);
  await expect(computeKey({ ...store, secureStorageAvailable: false })).rejects.toThrow();
  const journal = new ComputeHost(host);
  let enabled = false;
  let calls = 0;
  const endpoint: ComputeEndpoint = {
    key, enabled: () => enabled, pairingOpen: () => true, compare: async (_, fp) => fp,
    begin: async (peer, nonce) => journal.begin(peer, nonce),
    accept: async (pair, proof, compared) => journal.accept(pair, proof, key, compared),
    paired: async peer => journal.snapshot().peers.includes(peer),
    lookupGrant: (peer, project) => {
      const matches = journal.snapshot().grants.filter(g => g.peer === peer && g.project === project);
      return matches.length === 1 ? matches[0]?.id : undefined;
    },
    receive: async (peer, request, send) => {
      calls++;
      const { reply } = journal.receive(peer, request);
      if (reply) await send(reply);
    },
  };
  await expect(listenCompute(endpoint, '127.0.0.1', 0)).rejects.toThrow();
  enabled = true;
  journal.enable();
  const server = await listenCompute(endpoint, '127.0.0.1', 0);
  try {
    let saved = '';
    const client: ComputeClient = {
      key: generateKeyPairSync('ed25519').privateKey, dial: directDial('127.0.0.1', server.port),
      paired: async id => saved === id, save: async pair => { saved = pair.host; }, compare: async (_, fp) => fp,
    };
    await expect(pairCompute({ ...client, compare: async () => '' }, host)).rejects.toThrow();
    await expect(pairCompute(client, identity(generateKeyPairSync('ed25519').privateKey))).rejects.toThrow();
    const compare = endpoint.compare;
    endpoint.compare = async () => '';
    await expect(pairCompute(client, host)).rejects.toThrow();
    endpoint.compare = compare;
    expect(saved).toBe('');
    expect(journal.snapshot().peers).toEqual([]);
    expect((await pairCompute(client)).host).toBe(host);
    const peer = identity(client.key);
    const grant = journal.grant(peer, 'project', 'checkout');
    expect(await lookupComputeGrant(client, host, 'project')).toBe(grant);
    expect(await lookupComputeGrant(client, host, 'Project')).toBeUndefined();
    await expect(lookupComputeGrant(client, host, ' project')).rejects.toThrow();
    expect(calls).toBe(0);
    const request = { version: 1, host, peer, job: randomUUID(), grant, kind: 'start', bot: 'bot',
      project: 'project', prompt: 'fixture', commit: 'a'.repeat(40), runtime: 'fixture', model: 'fixture' } as const;
    const replies: unknown[] = [];
    const collect = async (reply: unknown) => { replies.push(reply); };
    await requestCompute(client, request, collect);
    await requestCompute(client, request, collect);
    expect(replies).toEqual([expect.objectContaining({ kind: 'accepted' }), replies[0]]);
    const other = generateKeyPairSync('ed25519').privateKey;
    await expect(requestCompute({ ...client, key: other }, { ...request, peer: identity(other) }, collect)).rejects.toThrow();
    await expect(lookupComputeGrant({ ...client, key: other }, host, 'project')).rejects.toThrow();
    journal.revoke(grant);
    expect(await lookupComputeGrant(client, host, 'project')).toBeUndefined();
    endpoint.lookupGrant = () => { journal.unpair(peer); return grant; };
    await expect(lookupComputeGrant(client, host, 'project')).rejects.toThrow();
    enabled = false;
    await expect(requestCompute(client, request, collect)).rejects.toThrow();
    expect(calls).toBe(2);
  } finally { server.close(); }
});

it('marks only a raw TCP deadline as eligible for fallback', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const pending = directDial('127.0.0.1', 1)();
    vi.advanceTimersByTime(10_000);
    await expect(pending).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    await expect(directDial('', 1)()).rejects.not.toHaveProperty('code');
  } finally { vi.useRealTimers(); }
});
