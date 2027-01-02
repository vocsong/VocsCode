import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { identity } from '../src/main/bot-compute';
import { HostRunner } from '../src/main/bot-compute-runner';
import { runnerChannel, resumeCompute } from '../src/main/bot-compute-channel';
import { directDial, listenCompute, lookupComputeGrant, pairCompute, requestCompute } from '../src/main/bot-compute-direct';
import { computeWorkerd } from './support/compute-workerd';
import { openComputeVault } from '../src/main/bot-compute-vault';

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
  const launch = vi.fn(async () => 'local-job');
  const journal = new HostRunner(join(dir, 'host'), host, {
    check: () => {}, settings: () => ({ inheritedLimit: 1, hostCap: 1 }), unavailable: async () => undefined,
  }, {
    lookup: async () => undefined, startRestricted: launch, decide: async () => {}, stop: async () => true, message: async () => '',
  }, {
    inspect: async checkout => ({ checkout, identity: 'fixture' }), prepare: async () => ({ path: 'tree', branch: 'branch' }),
  });
  onTestFinished(() => journal.close());
  journal.enable();
  let now = Date.now();
  let fingerprint = '';
  const failed = vi.fn();
  const window = runnerChannel(journal, key, async (_, fp) => { fingerprint = fp; return fp; }, failed, () => now);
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
    const grant = await journal.link(pair.peer, 'repo', 'fixture');
    expect(await lookupComputeGrant(client, host, 'repo')).toBe(grant);
    const restarted = await openComputeVault(dir);
    enabled = true;
    const mismatch = identity(generateKeyPairSync('ed25519').privateKey);
    await expect(pairCompute(client, mismatch)).rejects.toThrow();
    expect(relayCalls).toBe(0);
    server.close();
    const fixture = await computeWorkerd();
    let selected = key;
    const listening = fixture.host.listen({ ...window.endpoint, get key() { return selected; } });
    try {
      await expect(fixture.unsigned.dial()).rejects.toThrow();
      await expect(fixture.foreign.dial()).rejects.toThrow();
      const fallback = restarted.client(direct, () => enabled, async () => {
        relayCalls++;
        return fixture.controller.dial();
      }, client.compare);
      const prompt = 'private-compute-fixture-12345';
      const request = { version: 1, kind: 'start', job: randomUUID(), host, peer: pair.peer, grant,
        bot: 'test', project: 'repo', prompt, commit: 'a'.repeat(40), runtime: 'fixture', model: 'fixture' } as const;
      const replies: string[] = [];
      await requestCompute(fallback, request, async reply => { replies.push(reply.kind); });
      expect(replies).toEqual(['accepted']);
      expect(fixture.bytes().length).toBeGreaterThan(0);
      expect(fixture.bytes().includes(prompt)).toBe(false);
      expect(launch).toHaveBeenCalledOnce();
      for (let i = 0; i < 257; i++) journal.publish(request.job, { channel: 'diff', value: { patch: `patch ${i}` } });
      const resume = { version: 1, kind: 'resume', job: request.job, host, peer: pair.peer, grant, after: 0 } as const;
      const history = await resumeCompute(fallback, resume);
      expect(history.frames).toHaveLength(256);
      expect(history.missing).toEqual({ first: 1, last: history.cursor - 256 });
      expect(history.frames.at(-1)).toMatchObject({ cursor: history.cursor, payload: JSON.stringify({ patch: 'patch 256' }) });
      expect(failed).not.toHaveBeenCalled();
      selected = generateKeyPairSync('ed25519').privateKey;
      await expect(requestCompute(fallback, request, async () => {})).rejects.toThrow();
      selected = key;
      journal.revoke(grant);
      await expect(resumeCompute(fallback, resume)).rejects.toThrow();
      await restarted.unpair(host);
      await expect(requestCompute(fallback, request, async () => {})).rejects.toThrow();
      expect(await (await openComputeVault(dir)).paired(host)).toBe(false);
      expect(relayCalls).toBe(4);
      const idle = await fixture.expiring.dial();
      const expired = vi.fn();
      idle.listen(() => {}, expired);
      await vi.waitFor(() => expect(expired).toHaveBeenCalledOnce(), { timeout: 5000 });
      const active = await fixture.controller.dial();
      const disconnected = vi.fn();
      active.listen(() => {}, disconnected);
      expect((await fixture.revoke()).ok).toBe(true);
      const marker = Buffer.from('revoked-frame-must-never-arrive');
      active.send(marker);
      await vi.waitFor(() => expect(disconnected).toHaveBeenCalledOnce(), { timeout: 3000 });
      expect(fixture.bytes().includes(marker)).toBe(false);
      await expect(fixture.controller.dial()).rejects.toThrow();
    } finally { await fixture.close(); await listening; }
  } finally { server.close(); }
}, 60_000);
