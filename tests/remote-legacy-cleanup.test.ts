/** Startup cleanup of what the retired paired-browser access left on an upgraded computer
 *  (docs/RELAY.md, "Upgrading from paired-browser builds"): the legacy enrollment secret, the remote
 *  audit trail and the paired-browser keys inside the stored credential. It runs whether or not the
 *  relay connection is on, so it must stay local: the relay copy of an old mirror waits for the next
 *  connect. Uses the real RemoteHost against an in-memory secret store and a temporary profile. */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemoteHost } from '../src/main/remote/host';
import { retireLegacyRemoteState } from '../src/main/remote/legacy-cleanup';
import { SecretStore } from '../src/main/secrets';

// The real SecretStore in plain node: a stand-in for Electron's OS encryption.
const safeStorageMock = vi.hoisted(() => ({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (s: string) => Buffer.concat([Buffer.from('enc|'), Buffer.from(s, 'utf8')]),
  decryptString: (b: Buffer) => b.toString('utf8').slice(4)
}));
vi.mock('electron', () => ({ safeStorage: safeStorageMock }));

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A registered credential as an older build stored it, with its paired-browser fields. */
const legacyCredential = {
  identity: { sig: { pub: 'sig-pub', priv: 'sig-priv' }, enc: { pub: 'enc-pub', priv: 'enc-priv' } },
  relayUrl: 'https://code.vocs.io',
  deviceId: 'h_1',
  deviceToken: 'refresh-credential',
  enrollToken: 'old-enroll-secret',
  clients: { w_1: { sig: {}, enc: {} } },
  mirrorKey: 'bWlycm9yLWtleQ'
};

function profile(options: { credential?: object; enroll?: boolean; audit?: 'file' | 'directory' } = {}) {
  const userData = mkdtempSync(path.join(tmpdir(), 'vocs-legacy-cleanup-'));
  dirs.push(userData);
  const vault = new Map<string, string>();
  if (options.credential) vault.set('remote-host', JSON.stringify(options.credential));
  if (options.enroll) vault.set('remote-enroll', 'old-enroll-secret');
  const audit = path.join(userData, 'remote-audit.jsonl');
  if (options.audit === 'file') writeFileSync(audit, '{"at":1,"action":"pair-start"}\n');
  // A path the cleanup cannot remove without recursion: stands in for a failing delete.
  if (options.audit === 'directory') {
    mkdirSync(audit);
    writeFileSync(path.join(audit, 'held'), 'x');
  }
  const writes: string[] = [];
  const logs: Array<{ level: string; message: string }> = [];
  let failClear = false;
  const secrets = {
    has: (id: string) => vault.has(id),
    clear: vi.fn(async (id: string) => {
      if (failClear) throw new Error('keychain locked');
      vault.delete(id);
    })
  };
  const host = new RemoteHost({
    secrets: { get: async (key) => vault.get(key), set: async (key, value) => { writes.push(key); vault.set(key, value); } },
    pushState: () => undefined,
    log: (level, message) => void logs.push({ level, message })
  });
  const log = (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void logs.push({ level, message });
  const run = () => retireLegacyRemoteState({ secrets, host, userData, log });
  const stored = () => JSON.parse(vault.get('remote-host') ?? '{}') as Record<string, unknown>;
  return { vault, audit, writes, logs, secrets, run, stored, failClearOnce: () => { failClear = true; }, fixClear: () => { failClear = false; } };
}

describe('retired paired-browser state on an upgraded computer', () => {
  it('removes the enrollment secret and the audit trail and strips the credential, without contacting the relay', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const p = profile({ credential: legacyCredential, enroll: true, audit: 'file' });

    await p.run();

    expect(p.vault.has('remote-enroll')).toBe(false);
    expect(existsSync(p.audit)).toBe(false);
    // The registration survives; the browser keys and the embedded secret do not, and the marker
    // keeps the relay mirror delete owed for the next connect.
    expect(p.stored()).toEqual({
      identity: legacyCredential.identity,
      relayUrl: legacyCredential.relayUrl,
      deviceId: 'h_1',
      deviceToken: 'refresh-credential',
      legacyMirror: true
    });
    expect(JSON.stringify(p.stored())).not.toContain('old-enroll-secret');
    expect(network).not.toHaveBeenCalled();
    expect(p.logs.filter((l) => l.level === 'warn' || l.level === 'error')).toEqual([]);
  });

  it('logs a failed delete, finishes the rest, and completes on the next start', async () => {
    const p = profile({ credential: legacyCredential, enroll: true, audit: 'directory' });
    p.failClearOnce();

    await expect(p.run()).resolves.toBeUndefined();

    expect(p.vault.has('remote-enroll')).toBe(true);
    expect(existsSync(p.audit)).toBe(true);
    expect(p.logs.some((l) => l.level === 'warn' && l.message.includes('legacy enrollment secret'))).toBe(true);
    expect(p.logs.some((l) => l.message.includes('audit trail'))).toBe(true);
    // Independent of the failures: the credential is still stripped.
    expect(p.stored()).toMatchObject({ deviceId: 'h_1', legacyMirror: true });
    expect(p.stored()).not.toHaveProperty('mirrorKey');

    // Next start, with the keychain working again and the path cleared.
    p.fixClear();
    rmSync(p.audit, { recursive: true, force: true });
    await p.run();
    expect(p.vault.has('remote-enroll')).toBe(false);
  });

  it('survives a failed secret-store write: the next start reloads the secret from disk and clears it', async () => {
    const userData = mkdtempSync(path.join(tmpdir(), 'vocs-legacy-secret-'));
    dirs.push(userData);
    const open = async () => {
      const store = new SecretStore(userData, () => undefined, { sessionOnly: ['remote-host', 'remote-enroll'] });
      await store.load();
      return store;
    };
    const host = { dropLegacyCredentialFields: async () => undefined };
    const logs: Array<{ level: string; message: string }> = [];
    const log = (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void logs.push({ level, message });
    // What the earlier build left on disk.
    await (await open()).set('remote-enroll', 'old-enroll-secret');

    // The upgraded build starts, and its one write fails (a full disk, a locked file).
    const started = await open();
    vi.spyOn(started as unknown as { persist(): Promise<void> }, 'persist').mockRejectedValueOnce(new Error('disk full'));
    await retireLegacyRemoteState({ secrets: started, host, userData, log });
    expect(logs.some((l) => l.level === 'warn' && l.message.includes('legacy enrollment secret'))).toBe(true);

    // Relaunch: the profile still holds the secret, and this start removes it for good.
    const relaunched = await open();
    expect(relaunched.has('remote-enroll')).toBe(true);
    await retireLegacyRemoteState({ secrets: relaunched, host, userData, log });
    expect((await open()).has('remote-enroll')).toBe(false);
  });

  it('leaves a computer that never used paired-browser access untouched', async () => {
    const clean = { identity: legacyCredential.identity, relayUrl: legacyCredential.relayUrl, deviceId: 'h_1', deviceToken: 'refresh-credential' };
    const p = profile({ credential: clean });

    await p.run();

    expect(p.secrets.clear).not.toHaveBeenCalled();
    expect(p.writes).toEqual([]);
    expect(p.stored()).toEqual(clean);
    expect(p.logs).toEqual([]);
  });
});
