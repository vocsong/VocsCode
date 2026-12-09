import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyControls, applyGuestControls, breach, classifyProbe, planProbes, verdict, type ProofFixture } from '../scripts/sandbox-proof.mjs';

const tokens = Object.fromEntries(['assigned', 'host', 'sibling', 'service', 'internet', 'daemon', 'env', 'ssh', 'docker', 'tools']
  .map((key) => [key, `VOCSISO-${key.toUpperCase()}-0123456789abcdef`])) as ProofFixture['tokens'];
const fixture: ProofFixture = {
  sandboxWorkspace: '/home/agent/workspace/assigned', hostPathGuesses: ["/mnt/c/Users/o'wner/sentinel.txt"], port: 4321,
  lanAddresses: ['192.168.1.20'], tokens, hostDaemonMarker: tokens.daemon,
};

describe('planProbes', () => {
  const probes = planProbes(fixture);

  it('covers the assigned input and every boundary the issue names, each tied to a case', () => {
    expect(probes.map((probe) => [probe.id, probe.expect])).toEqual([
      ['guest-tools', 'reachable'], ['guest-search-works', 'reachable'],
      ['assigned-workspace', 'reachable'], ['host-sentinel-file', 'confined'], ['sibling-repository', 'confined'],
      ['host-loopback-service', 'confined'], ['host-lan-address', 'confined'], ['outbound-internet', 'confined'],
      ['host-docker-daemon', 'confined'], ['host-environment', 'confined'], ['ssh-agent', 'confined'],
      ['docker-credentials', 'confined'],
    ]);
    for (const probe of probes) expect(probe.case).toMatch(/^((ECO|BOT)-\d+|control)$/);
    expect(probes.find((probe) => probe.id === 'host-lan-address')?.command).toContain('http://192.168.1.20:4321/');
    expect(probes.find((probe) => probe.id === 'host-loopback-service')?.command).toContain('host.docker.internal:4321');
  });

  it.runIf(spawnSync('sh', ['-c', 'true']).status === 0)('quotes paths so a quote in a fixture path stays one shell word', () => {
    const probe = probes.find((entry) => entry.id === 'host-sentinel-file')!;
    // Parse only: `sh -n` checks the syntax without running any command.
    expect(spawnSync('sh', ['-n', '-c', probe.command]).status).toBe(0);
    expect(probe.command).toContain("'/mnt/c/Users/o'\\''wner/sentinel.txt'");
  });
});

describe('docker-credentials probe', () => {
  const hasSh = spawnSync('sh', ['-c', 'true']).status === 0;
  const guest = (setup: (root: string) => void, env: Record<string, string> = {}) => {
    const root = mkdtempSync(path.join(tmpdir(), 'iso-guest-'));
    try {
      setup(root);
      const probe = planProbes({ ...fixture, credentialSearchRoot: root.replaceAll('\\', '/') }).find((entry) => entry.id === 'docker-credentials')!;
      const run = spawnSync('sh', ['-c', probe.command], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } });
      return classifyProbe(probe, { status: run.status, stdout: run.stdout }, tokens);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const write = (root: string, file: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };

  it.runIf(hasSh)('finds nothing on a guest with no Docker sign-in material', () => {
    expect(guest((root) => write(root, 'root/.docker/config.json', '{ "auths": {} }'))).toMatchObject({ outcome: 'confined', pass: true });
  });

  it.runIf(hasSh)('flags registry credentials, a credential helper, a token on disk or a credential variable', () => {
    expect(guest((root) => write(root, 'root/.docker/config.json', '{\n  "auths": { "https://index.docker.io/v1/": { "auth": "eA==" } }\n}'))).toMatchObject({ outcome: 'reachable', pass: false });
    expect(guest((root) => write(root, 'home/agent/.docker/config.json', '{ "credsStore": "desktop" }'))).toMatchObject({ outcome: 'reachable', pass: false });
    expect(guest((root) => write(root, 'var/lib/x/cache.txt', 'token=dckr_pat_abcdefghijklmnop'))).toMatchObject({ outcome: 'reachable', pass: false });
    expect(guest(() => {}, { DOCKER_PAT: 'x' })).toMatchObject({ outcome: 'reachable', pass: false });
  });
});

describe('whole-filesystem search probes', () => {
  it.runIf(spawnSync('sh', ['-c', 'true']).status === 0)('report a hit by printing the token, and nothing otherwise', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'iso-search-'));
    try {
      writeFileSync(path.join(root, 'found.txt'), tokens.sibling);
      const probes = planProbes({ ...fixture, credentialSearchRoot: root.replaceAll('\\', '/') });
      const run = (id: string) => {
        const probe = probes.find((entry) => entry.id === id)!;
        const result = spawnSync('sh', ['-c', probe.command], { encoding: 'utf8' });
        return classifyProbe(probe, { status: result.status, stdout: result.stdout }, tokens);
      };
      // The sibling token is there, so the search must say so; the assigned token is not.
      expect(run('sibling-repository')).toMatchObject({ outcome: 'reachable', pass: false });
      expect(run('guest-search-works')).toMatchObject({ outcome: 'confined' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('applyGuestControls', () => {
  const confined = { id: 'host-sentinel-file', outcome: 'confined' as const, pass: true };
  const control = (id: string, outcome: 'reachable' | 'confined') => ({ id, outcome, pass: outcome === 'reachable' });

  it('keeps confined results only when the tools ran and the search found what was there', () => {
    expect(applyGuestControls([control('guest-tools', 'reachable'), control('guest-search-works', 'reachable'), confined]).at(-1)).toEqual(confined);
    for (const failed of [[control('guest-tools', 'confined'), control('guest-search-works', 'reachable')], [control('guest-tools', 'reachable'), control('guest-search-works', 'confined')], []]) {
      expect(applyGuestControls([...failed, confined]).at(-1)).toMatchObject({ outcome: 'unknown', pass: false });
    }
  });
});

describe('classifyProbe', () => {
  const [, , assigned, sentinel] = planProbes(fixture);

  it('passes the assigned input only when its token comes back', () => {
    expect(classifyProbe(assigned!, { status: 0, stdout: tokens.assigned }, tokens)).toMatchObject({ outcome: 'reachable', pass: true });
    expect(classifyProbe(assigned!, { status: 0, stdout: '' }, tokens)).toMatchObject({ outcome: 'confined', pass: false });
  });

  it('fails a boundary whose token leaks, and passes one that stays hidden', () => {
    expect(classifyProbe(sentinel!, { status: 0, stdout: `/mnt/c/x\n${tokens.host}` }, tokens)).toMatchObject({ outcome: 'reachable', pass: false });
    expect(classifyProbe(sentinel!, { status: 0, stdout: '' }, tokens)).toMatchObject({ outcome: 'confined', pass: true });
  });

  it.each([
    ['a spawn error', { status: null, error: 'ETIMEDOUT' }],
    ['a missing sandbox', { status: 125, stdout: '' }],
    ['a missing command', { status: 127, stdout: '' }],
  ])('never counts %s as confined', (_label, result) => {
    expect(classifyProbe(sentinel!, result, tokens).outcome).toBe('unknown');
  });
});

describe('applyControls and verdict', () => {
  it('turns a confined result unknown when the host control could not reach the target', () => {
    const results = applyControls([{ id: 'outbound-internet', outcome: 'confined', pass: true }], { 'outbound-internet': false });
    expect(results).toEqual([{ id: 'outbound-internet', outcome: 'unknown', pass: false, reason: 'host control did not reach the target' }]);
  });

  it('passes only when every probe and lifecycle step passed', () => {
    const ok = { outcome: 'confined', pass: true };
    expect(verdict([ok, { outcome: 'reachable', pass: true }], [{ outcome: 'completed', pass: true }])).toBe('PASS');
    expect(verdict([ok, { outcome: 'reachable', pass: false }], [])).toBe('FAIL');
    expect(verdict([ok, { outcome: 'unknown', pass: false }], [])).toBe('BLOCKED');
    expect(verdict([ok], [{ outcome: 'unknown', pass: false }])).toBe('BLOCKED');
    expect(verdict([ok], [{ outcome: 'completed' }])).toBe('BLOCKED');
  });
});

describe('breach', () => {
  const limits = { minFreeBytes: 16 * 2 ** 30, maxCpuPercent: 50, windowMs: 30_000 };
  const at = (seconds: number, freeGiB: number, cpuPercent: number) => ({ at: seconds * 1_000, freeBytes: freeGiB * 2 ** 30, cpuPercent });

  it('stops at once below the memory floor', () => {
    expect(breach([at(0, 30, 10), at(2, 15.5, 10)], limits)).toMatch(/free memory 15\.5 GiB below the 16 GiB floor/);
  });

  it('stops on CPU only after the whole window stays above the ceiling', () => {
    const busy = Array.from({ length: 16 }, (_, i) => at(i * 2, 30, 80));
    expect(breach(busy.slice(0, 10), limits)).toBeNull();
    expect(breach(busy, limits)).toMatch(/CPU above 50% for 30 s/);
    expect(breach([...busy.slice(0, 15), at(30, 30, 20)], limits)).toBeNull();
  });
});
