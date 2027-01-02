import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ComputeHost, identity } from '../src/main/bot-compute';
import { directDial, listenCompute, lookupComputeGrant, pairCompute, requestCompute } from '../src/main/bot-compute-direct';
import { pairingHost, serveRelay } from '../src/main/bot-compute-transport';
import { openComputeVault } from '../src/main/bot-compute-vault';
import { loopbackCompute } from './support/compute-loopback';

// Only the OS keychain is simulated. SecretStore and its atomic profile writes are real.
vi.mock('electron', () => ({ safeStorage: {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (text: string) => Buffer.from(text),
  decryptString: (bytes: Buffer) => bytes.toString(),
} }));

it('uses one durable pin for offline TCP and authenticated encrypted relay; never retries a refusal', async ({ onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), 'compute-transport-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const controller = await openComputeVault(dir);
  const key = generateKeyPairSync('ed25519').privateKey;
  const host = identity(key);
  const journal = new ComputeHost(host);
  journal.enable();
  let now = Date.now();
  let fingerprint = '';
  const window = pairingHost({
    key, enabled: () => true, compare: async (_, fp) => { fingerprint = fp; return fp; },
    begin: async (peer, nonce) => journal.begin(peer, nonce),
    accept: async (pair, proof, compared) => journal.accept(pair, proof, key, compared),
    paired: async peer => journal.snapshot().peers.includes(peer),
    lookupGrant: (peer, project) => journal.snapshot().grants.find(g => g.peer === peer && g.project === project)?.id,
    receive: async (peer, request, send) => {
      const { reply } = journal.receive(peer, request);
      if (reply) await send(reply);
    },
  }, () => now);
  const server = await listenCompute(window.endpoint, '127.0.0.1', 0);
  let relayCalls = 0;
  let enabled = false;
  const direct = directDial('127.0.0.1', server.port);
  const relay = async () => { relayCalls++; throw new Error('unexpected fallback'); };
  const client = controller.client(direct, () => enabled, relay, async (_, fp) => fp);
  try {
    await expect(pairCompute(client)).rejects.toThrow();
    window.open();
    now = window.expiresAt;
    await expect(pairCompute(client)).rejects.toThrow();
    window.open();
    enabled = true;
    await expect(pairCompute({ ...client, compare: async () => '' })).rejects.toThrow();
    expect(relayCalls).toBe(0);
    enabled = false;
    const pair = await pairCompute(client);
    expect(fingerprint).not.toBe('');
    expect(window.endpoint.pairingOpen()).toBe(false);
    const grant = journal.grant(pair.peer, 'repo', 'fixture');
    expect(await lookupComputeGrant(client, host, 'repo')).toBe(grant);
    const restarted = await openComputeVault(dir);
    enabled = true;
    const mismatch = identity(generateKeyPairSync('ed25519').privateKey);
    await expect(pairCompute(client, mismatch)).rejects.toThrow();
    expect(relayCalls).toBe(0);
    server.close();
    const fixture = await loopbackCompute();
    try {
      const fallback = restarted.client(direct, () => enabled, async () => {
        relayCalls++;
        const { pc, mac } = await fixture.connect();
        void serveRelay(mac, window.endpoint, () => enabled).catch(() => mac.close());
        return pc;
      }, client.compare);
      const prompt = 'private-compute-fixture-12345';
      const request = { version: 1, kind: 'start', job: randomUUID(), host, peer: pair.peer, grant,
        bot: 'test', project: 'repo', prompt, commit: 'a'.repeat(40), runtime: 'fixture', model: 'fixture' } as const;
      const replies: string[] = [];
      await requestCompute(fallback, request, async reply => { replies.push(reply.kind); });
      expect(replies).toEqual(['accepted']);
      expect(fixture.bytes().length).toBeGreaterThan(0);
      expect(fixture.bytes().includes(prompt)).toBe(false);
      const substituted = restarted.client(direct, () => enabled, async () => {
        const { pc, mac } = await fixture.connect();
        const impostor = { ...window.endpoint, key: generateKeyPairSync('ed25519').privateKey };
        void serveRelay(mac, impostor, () => enabled).catch(() => mac.close());
        return pc;
      }, client.compare);
      await expect(requestCompute(substituted, request, async () => {})).rejects.toThrow();
      await restarted.unpair(host);
      await expect(requestCompute(fallback, request, async () => {})).rejects.toThrow();
      expect(await (await openComputeVault(dir)).paired(host)).toBe(false);
      expect(relayCalls).toBe(1);
    } finally { await fixture.close(); }
  } finally { server.close(); }
});
