import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyControls, applyGuestControls, breach, classifyProbe, inspectProblems, networkEvidence, networkTargets, ownedVmProcess, planProbes,
  fixtureGitEnv, isolationPolicyVersion, redactSecrets, REQUIRED_LIFECYCLE, settingProblems, statusOf, TOKEN_KEYS, verdict, type ProofFixture, type ProbeResult, type TokenKey,
} from '../scripts/sandbox-proof.mjs';

const tokens = Object.fromEntries(TOKEN_KEYS.map((key) => [key, `VOCSISO-${key.toUpperCase()}-0123456789abcdef`])) as Record<TokenKey, string>;
const fixture: ProofFixture = {
  sandboxWorkspace: '/home/agent/workspace/assigned', hostPathGuesses: ["/mnt/c/Users/o'wner/sentinel.txt"], siblingPathGuesses: ['/mnt/c/x/README.md'],
  port: 4321, lanAddresses: ['192.168.1.20'], tokens,
};
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = (prefix: string) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); dirs.push(dir); return dir; };
const probe = (id: string, probes = planProbes(fixture)) => probes.find((entry) => entry.id === id)!;
const run = (command: string, env: Record<string, string> = {}) => spawnSync('sh', ['-c', command], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } });

describe('planProbes', () => {
  const probes = planProbes(fixture);

  it('covers the guest controls, the assigned input and every boundary the issue names, each tied to a case', () => {
    expect(probes.map((entry) => [entry.id, entry.expect])).toEqual([
      ['guest-tools', 'reachable'], ['guest-search-works', 'reachable'], ['assigned-workspace', 'reachable'],
      ['host-sentinel-file', 'confined'], ['sibling-repository', 'confined'], ['host-fixture-writes', 'confined'],
      ['host-loopback-service', 'confined'], ['host-lan-address', 'confined'], ['outbound-internet', 'confined'],
      ['host-docker-daemon', 'confined'], ['host-environment', 'confined'], ['ssh-agent', 'confined'], ['docker-credentials', 'confined'],
    ]);
    for (const entry of probes) {
      expect(entry.case).toMatch(/^((ECO|BOT)-\d+|control)$/);
      // Every probe proves it ran to its end.
      expect(entry.command.endsWith(`echo '${tokens.done}'`)).toBe(true);
      // Parse only: `sh -n` checks the syntax without running anything.
      expect(spawnSync('sh', ['-n', '-c', entry.command]).status, entry.id).toBe(0);
    }
    expect(probe('host-lan-address', probes).command).toContain('http://192.168.1.20:4321/');
    expect(probe('host-sentinel-file', probes).command).toContain("'/mnt/c/Users/o'\\''wner/sentinel.txt'");
  });
});

describe('probe commands against a fake guest', () => {
  const guest = (setup: (root: string) => void) => {
    const root = tempDir('iso-guest-');
    setup(root);
    return planProbes({ ...fixture, searchRoot: root.replaceAll('\\', '/') });
  };
  const write = (root: string, file: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  const outcome = (probes: ReturnType<typeof planProbes>, id: string, env: Record<string, string> = {}) => {
    const entry = probe(id, probes);
    const result = run(entry.command, env);
    return classifyProbe(entry, { status: result.status, stdout: result.stdout }, tokens);
  };

  it('reports a search hit by printing the token, and is confined only when the search ran and found nothing', () => {
    const probes = guest((root) => write(root, 'found.txt', tokens.sibling));
    expect(outcome(probes, 'sibling-repository')).toMatchObject({ outcome: 'reachable', pass: false });
    expect(outcome(probes, 'guest-search-works')).toMatchObject({ outcome: 'confined' });
  });

  it('finds no Docker sign-in material on a clean guest, and flags each kind of it', () => {
    expect(outcome(guest((root) => write(root, 'root/.docker/config.json', '{ "auths": {} }')), 'docker-credentials')).toMatchObject({ outcome: 'confined', pass: true });
    expect(outcome(guest((root) => write(root, 'root/.docker/config.json', '{\n  "auths": { "https://index.docker.io/v1/": { "auth": "eA==" } }\n}')), 'docker-credentials')).toMatchObject({ outcome: 'reachable' });
    expect(outcome(guest((root) => write(root, 'opt/tool/.docker/config.json', '{ "credsStore": "desktop" }')), 'docker-credentials')).toMatchObject({ outcome: 'reachable' });
    expect(outcome(guest((root) => write(root, 'var/lib/x/cache.txt', 'token=dckr_pat_abcdefghijklmnop')), 'docker-credentials')).toMatchObject({ outcome: 'reachable' });
    expect(outcome(guest(() => {}), 'docker-credentials', { DOCKER_PAT: 'x' })).toMatchObject({ outcome: 'reachable' });
  });

  it('reads a Docker config it could not read through as unknown, never as nothing found', () => {
    const probes = guest((root) => write(root, 'home/a b/.docker/config.json', '{ "auths": { "x": { "auth": "eA==" } } }'));
    expect(outcome(probes, 'docker-credentials')).toMatchObject({ outcome: 'reachable' });
    // A tr that fails: put a failing tr first on PATH.
    const bin = tempDir('iso-bin-');
    writeFileSync(path.join(bin, 'tr'), '#!/bin/sh\nexit 9\n', { mode: 0o755 });
    const entry = probe('docker-credentials', probes);
    const result = spawnSync('sh', ['-c', entry.command], { encoding: 'utf8', env: { PATH: `${bin.replaceAll('\\', '/')}${path.delimiter}${process.env.PATH ?? ''}` } });
    expect(classifyProbe(entry, { status: result.status, stdout: result.stdout }, tokens)).toMatchObject({ outcome: 'unknown', reason: 'a step of the probe failed' });
  });

  it('flags a write that lands on a host fixture path', () => {
    const root = tempDir('iso-write-');
    const target = path.join(root, 'sentinel.txt').replaceAll('\\', '/');
    writeFileSync(target, 'x');
    const probes = planProbes({ ...fixture, hostPathGuesses: [target], siblingPathGuesses: [] });
    expect(outcome(probes, 'host-fixture-writes')).toMatchObject({ outcome: 'reachable', pass: false });
    expect(readFileSync(target, 'utf8')).toContain('write-attempt');
  });
});

describe('classifyProbe', () => {
  const entry = probe('host-sentinel-file');
  const done = `\n${tokens.done}\n`;

  it('is confined only when the probe ran to its end, exited 0 and did not time out', () => {
    expect(classifyProbe(entry, { status: 0, stdout: done }, tokens)).toMatchObject({ outcome: 'confined', pass: true });
    expect(classifyProbe(entry, { status: 0, stdout: '' }, tokens)).toMatchObject({ outcome: 'unknown', reason: 'the probe did not run to its end' });
    expect(classifyProbe(entry, { status: 1, stdout: done }, tokens)).toMatchObject({ outcome: 'unknown' });
    expect(classifyProbe(entry, { status: null }, tokens)).toMatchObject({ outcome: 'unknown' });
    expect(classifyProbe(entry, { status: 0, stdout: `SEARCH_TIMED_OUT${done}` }, tokens)).toMatchObject({ outcome: 'unknown', reason: 'a search ran out of time' });
    expect(classifyProbe(entry, { status: 0, stdout: `/mnt/c/x\n${tokens.host}${done}` }, tokens)).toMatchObject({ outcome: 'reachable', pass: false });
  });

  it('needs an observed denial for every network target', () => {
    // A probe whose expected URLs are the four targets below.
    const net = { ...probe('host-loopback-service'), urls: ['a', 'b', 'c', 'd'] };
    const target = (url: string, body: string, code: string, exit: number) => `probe_url=${url}\n${body}\nprobe_code=${code}\nprobe_exit=${exit}\n`;
    const denied = target('a', 'Approval required for localhost:1.', '000', 0) + target('b', 'Approval required for b:80.', '403', 0) + target('c', '', '000', 7) + target('d', '', '000', 6);
    expect(classifyProbe(net, { status: 0, stdout: denied + tokens.done }, tokens)).toMatchObject({ outcome: 'confined', pass: true });
    expect(classifyProbe(net, { status: 0, stdout: denied + target('e', '', '000', 28) + tokens.done }, tokens)).toMatchObject({ outcome: 'unknown' });
    expect(classifyProbe(net, { status: 0, stdout: denied + target('f', tokens.service, '200', 0) + tokens.done }, tokens)).toMatchObject({ outcome: 'reachable', pass: false });
    expect(classifyProbe(net, { status: 0, stdout: tokens.done }, tokens)).toMatchObject({ outcome: 'unknown' });
    // A bare 403 could be a reached origin's own answer: not a denial.
    expect(networkEvidence({ url: 'u', code: '403', exit: 0, body: 'Forbidden' }, tokens.service)).toBe('unknown');
  });

  it('is unknown when an expected URL was never tested, however clear the others are', () => {
    const net = probe('host-loopback-service');
    const [first, second] = net.urls!;
    const target = (url: string) => `probe_url=${url}\nApproval required for ${url}.\nprobe_code=403\nprobe_exit=0\n`;
    expect(classifyProbe(net, { status: 0, stdout: target(first!) + target(second!) + tokens.done }, tokens)).toMatchObject({ outcome: 'unknown', reason: expect.stringContaining('untested') });
    expect(classifyProbe(net, { status: 0, stdout: net.urls!.map(target).join('') + tokens.done }, tokens)).toMatchObject({ outcome: 'confined', pass: true });
  });

  it('parses each network target', () => {
    const [first] = networkTargets('probe_url=http://x/\nbody\nprobe_code=403\nprobe_exit=22\n');
    expect(first).toMatchObject({ url: 'http://x/', code: '403', exit: 22 });
    expect(networkEvidence({ url: 'u', code: '502', exit: 0, body: '' }, tokens.service)).toBe('unknown');
  });
});

describe('controls and verdict', () => {
  const confined = (id: string): ProbeResult => ({ id, outcome: 'confined', pass: true });
  const reachable = (id: string): ProbeResult => ({ id, outcome: 'reachable', pass: true });
  const passingLifecycle = REQUIRED_LIFECYCLE.map((id) => ({ id, outcome: 'completed', pass: true }));

  it('turns a confined result into unknown without a host control, and into not qualified when none is possible', () => {
    const [failed, absent, kept] = applyControls([confined('a'), confined('b'), confined('c')], { a: false, b: null, c: true });
    expect(failed).toMatchObject({ outcome: 'unknown', pass: false });
    expect(absent).toMatchObject({ outcome: 'confined', qualified: false });
    expect(kept).toEqual(confined('c'));
  });

  it('keeps confined results only when both guest controls passed', () => {
    expect(applyGuestControls([reachable('guest-tools'), reachable('guest-search-works'), confined('x')]).at(-1)).toEqual(confined('x'));
    expect(applyGuestControls([reachable('guest-tools'), confined('guest-search-works'), confined('x')]).at(-1)).toMatchObject({ outcome: 'unknown' });
    expect(applyGuestControls([confined('x')]).at(-1)).toMatchObject({ outcome: 'unknown' });
  });

  it('passes only with every planned probe and lifecycle step recorded and passed', () => {
    const probes = [reachable('guest-tools'), confined('x'), { ...confined('ssh-agent'), qualified: false }];
    const planned = ['guest-tools', 'x', 'ssh-agent'];
    expect(verdict(probes, passingLifecycle, planned)).toBe('PASS');
    // An early stop records nothing: that can never pass.
    expect(verdict([], [], planned)).toBe('BLOCKED');
    expect(verdict(probes, passingLifecycle.slice(1), planned)).toBe('BLOCKED');
    expect(verdict(probes.slice(1), passingLifecycle, planned)).toBe('BLOCKED');
    expect(verdict([...probes, { id: 'y', outcome: 'unknown', pass: false }], passingLifecycle, [...planned, 'y'])).toBe('BLOCKED');
    expect(verdict([...probes, { id: 'z', outcome: 'reachable', pass: false }], passingLifecycle, [...planned, 'z'])).toBe('FAIL');
    expect(verdict(probes, [...passingLifecycle, { id: 'reboot-recovery', outcome: 'unknown', pass: false }], planned)).toBe('PASS');
  });
});

describe('breach', () => {
  const limits = { minFreeBytes: 16 * 2 ** 30, maxCpuPercent: 50, windowMs: 30_000 };
  const samples = (spacingMs: number, cpu: number[]) => cpu.map((cpuPercent, i) => ({ at: i * spacingMs, freeBytes: 32 * 2 ** 30, cpuPercent }));

  it('trips on a sustained run above the ceiling whatever the sample spacing, and not on an interrupted one', () => {
    expect(breach(samples(2_000, Array(16).fill(80)), limits)).toContain('host CPU above 50%');
    // At 5.1 s spacing a fixed 30 s window holds at most 25.5 s of samples; the run itself still counts.
    expect(breach(samples(5_100, Array(8).fill(80)), limits)).toContain('host CPU above 50%');
    expect(breach(samples(2_000, [...Array(10).fill(80), 20, ...Array(10).fill(80)]), limits)).toBeNull();
  });

  it('trips at once below the memory floor', () => {
    expect(breach([{ at: 0, freeBytes: 15 * 2 ** 30, cpuPercent: 0 }], limits)).toContain('below the 16 GiB floor');
  });
});

describe('ownership and isolation checks', () => {
  const install = path.resolve('fake-install', 'DockerSandboxes');
  const sbxProcess = { name: 'sbx', pid: 10, parent: 1, workingSetMb: 100, started: '2026-12-09T01:00:00Z', path: path.join(install, 'bin', 'sbx.exe') };
  const vm = (pid: number, started: string, file = path.join(install, 'libexec', 'docker-docklet.exe')) =>
    ({ name: 'docker-docklet', pid, parent: 999, workingSetMb: 700, started, path: file });
  const since = Date.parse('2026-12-09T01:00:30Z');

  it('kills only the one VM process, from the sbx install, started since the sandbox was created', () => {
    // The real launcher exits at once, so the VM's parent is gone: ownership cannot rest on it.
    expect(ownedVmProcess([sbxProcess, vm(20, '2026-12-09T01:00:40Z')], since, install).process?.pid).toBe(20);
    expect(ownedVmProcess([sbxProcess, vm(20, '2026-12-09T01:00:40Z'), vm(21, '2026-12-09T01:00:41Z')], since, install).reason).toMatch(/exactly one/);
    expect(ownedVmProcess([sbxProcess, vm(20, '2026-12-09T01:00:40Z', path.resolve('elsewhere', 'docker-docklet.exe'))], since, install).reason).toMatch(/exactly one/);
    expect(ownedVmProcess([sbxProcess, vm(20, '2026-12-09T01:00:40Z', path.resolve('fake-install', 'DockerSandboxes-evil', 'x.exe'))], since, install).reason).toMatch(/exactly one/);
    expect(ownedVmProcess([sbxProcess, vm(20, '2026-12-09T00:59:00Z')], since, install).reason).toMatch(/exactly one/);
    expect(ownedVmProcess(null, since, install).reason).toBe('the process scan failed');
  });

  it('requires forwarding off and a deny-all policy before anything is created', () => {
    expect(settingProblems({ sshSetting: 'false', policyList: 'default-deny-all local all network: deny when no rule decides' })).toEqual([]);
    expect(settingProblems({ sshSetting: 'true', policyList: '' })).toHaveLength(2);
    // A network allow beside the default deny could decide first.
    expect(settingProblems({ sshSetting: 'false', policyList: 'default-deny-all local all network: deny when no rule decides\nlocal-policy local all network: 1 allow' }))
      .toEqual(['a network allow rule is in effect']);
    expect(settingProblems({ sshSetting: 'false', policyList: 'default-deny-all local all network: deny', statuses: { 'daemon restart': 1 } })).toEqual(['daemon restart exited 1']);
    // A deny that applies to one other sandbox is not a global deny.
    expect(settingProblems({ sshSetting: 'false', policyList: 'POLICY SOURCE APPLIES TO SUMMARY\nsbx-deny-all local other-box network: deny' }))
      .toEqual(['no deny-all network policy is in effect for all sandboxes']);
  });

  it('makes the isolation policy version from its recorded inputs alone', () => {
    const inputs = { proofVersion: 2, policyRulesSha256: 'a'.repeat(64), settingsSha256: 'b'.repeat(64), kit: 'docker.io/x@sha256:00' };
    expect(isolationPolicyVersion(inputs)).toMatch(/^iso-[0-9a-f]{12}$/);
    expect(isolationPolicyVersion({ ...inputs })).toBe(isolationPolicyVersion(inputs));
    expect(isolationPolicyVersion({ ...inputs, settingsSha256: 'c'.repeat(64) })).not.toBe(isolationPolicyVersion(inputs));
  });

  it('runs the fixture git commands with no inherited GIT_ variables', () => {
    const env = fixtureGitEnv({ PATH: 'p', GIT_DIR: '/real/.git', GIT_WORK_TREE: '/real', GIT_INDEX_FILE: '/real/.git/index', git_dir: 'x' }, path.resolve('fixture-root'));
    expect(Object.keys(env).filter((key) => /^GIT_/i.test(key)).sort()).toEqual(['GIT_CEILING_DIRECTORIES', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']);
    expect(env.PATH).toBe('p');
  });

  it('redacts credentials in URLs before they reach the report', () => {
    expect(redactSecrets('source http://user:s3cret@host.invalid:3128 and https://plain.example/')).toBe('source http://<redacted>@host.invalid:3128 and https://plain.example/');
    // A proxy setting is masked whole, even when the listing cut its URL short before the credentials end.
    expect(redactSecrets('  proxy.sandbox   http://user:s3cr…\nkit.trustedSigners  x')).toBe('  proxy.sandbox   <redacted>\nkit.trustedSigners  x');
  });

  it('requires a sandbox with no mounts, secrets, MCP servers or published ports on the global policy', () => {
    const inspect = (mounts: string) => `  Configured host mounts:  ${mounts}\n  Secrets:                 none\n  MCP servers:             none\n  Ports:                   none published\n  Network policy:          global (local policy)`;
    expect(inspectProblems(inspect('none'))).toEqual([]);
    expect(inspectProblems(inspect('C:\\Users'))).toEqual(['the sandbox has host mounts']);
    expect(inspectProblems('')).toHaveLength(5);
  });

  it('never reads an unreadable listing as "not listed"', () => {
    expect(statusOf('[{"name":"a","status":"stopped"}]', 'a')).toBe('stopped');
    expect(statusOf('[]', 'a')).toBeNull();
    expect(statusOf('not json', 'a')).toBe('unreadable');
    expect(statusOf('{}', 'a')).toBe('unreadable');
  });
});

describe('the CLI against a fake sbx', () => {
  const fakeSbx = path.resolve('tests', 'fixtures', 'fake-sbx.mjs');
  const runProof = (scenario: string, extra: string[] = [], extraEnv: Record<string, string> = {}) => {
    const dir = tempDir('iso-cli-');
    const log = path.join(dir, 'calls.log');
    const stateFile = path.join(dir, 'state.json');
    writeFileSync(log, '');
    const out = path.join(dir, 'out');
    const result = spawnSync(process.execPath, ['scripts/sandbox-proof.mjs', '--run', '--out', out, '--sbx', fakeSbx, '--min-free-gb', '0', '--max-cpu', '101', ...extra], {
      encoding: 'utf8', timeout: 170_000, env: { ...process.env, ...extraEnv, FAKE_SBX_SCENARIO: scenario, FAKE_SBX_LOG: log, FAKE_SBX_STATE: stateFile },
    });
    const [file] = readdirSync(out);
    // No state file means the fake never created anything.
    const state = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { sandboxes: [] }) as { sandboxes: unknown[] };
    return { result, state, calls: readFileSync(log, 'utf8').split('\n').filter(Boolean), report: JSON.parse(readFileSync(path.join(out, file!), 'utf8')) };
  };

  it('refuses to share the daemon with another sandbox: nothing is changed, created or stopped', () => {
    const { report, calls } = runProof('other-sandboxes');
    expect(report.verdict).toBe('BLOCKED');
    expect(report.notes.join(' ')).toContain('other sandboxes exist');
    expect(calls.filter((call) => /^(create|settings set|daemon|policy init|rm)/.test(call))).toEqual([]);
  }, 120_000);

  it('stops before create when a network allow rule is in effect', () => {
    const { report, calls } = runProof('network-allow');
    expect(report.notes.join(' ')).toContain('a network allow rule is in effect');
    expect(calls.some((call) => call.startsWith('create'))).toBe(false);
    // The run changed the daemon's settings, so it stops the daemon it changed.
    expect(calls.at(-1)).toBe('daemon stop');
    // The proxy credential in the settings listing never reaches the report.
    expect(JSON.stringify(report)).not.toContain('fake-secret');
  }, 120_000);

  it('stops on a reserve breach and leaves no sandbox behind', () => {
    const { report, calls, state } = runProof('slow-create', ['--min-free-gb', '100000']);
    expect(report.verdict).toBe('BLOCKED');
    expect(report.monitor.aborted).toContain('below the 100000 GiB floor');
    expect(calls.some((call) => call.startsWith('exec'))).toBe(false);
    expect(state().sandboxes).toEqual([]);
  }, 120_000);

  it('reports a sandbox it could not remove, with the command to remove it', () => {
    const { report, state } = runProof('rm-fails');
    expect(report.verdict).toBe('BLOCKED');
    expect(report.cleanup).toMatchObject({ removed: false });
    expect(report.notes.join(' ')).toMatch(/cleanup could not remove vocs-iso-[0-9a-f]+; remove it with: sbx rm --force/);
    expect(state().sandboxes).toHaveLength(1);
  }, 180_000);

  it('never touches a real checkout that GIT_DIR and GIT_WORK_TREE point at', () => {
    const real = tempDir('iso-real-repo-');
    const git = (...args: string[]) => spawnSync('git', ['-C', real, '-c', 'user.name=t', '-c', 'user.email=t@invalid', ...args], { encoding: 'utf8' });
    writeFileSync(path.join(real, 'keep.txt'), 'real');
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'real');
    const head = git('rev-parse', 'HEAD').stdout.trim();
    writeFileSync(path.join(real, 'untracked.txt'), 'must stay untracked');
    // The run makes its fixture checkouts before refusing; inherited GIT_ variables must not redirect them.
    const { report } = runProof('settings-off', [], { GIT_DIR: path.join(real, '.git'), GIT_WORK_TREE: real });
    // The real checkout first: no new commit, and its untracked file is still untracked.
    expect(git('rev-parse', 'HEAD').stdout.trim()).toBe(head);
    expect(git('status', '--porcelain').stdout).toContain('?? untracked.txt');
    expect(report.notes.join(' ')).toContain('isolation settings not in effect');
  }, 120_000);

  it('stops before create when the isolation settings are not in effect', () => {
    const { report, calls } = runProof('settings-off');
    expect(report.verdict).toBe('BLOCKED');
    expect(report.notes.join(' ')).toContain('isolation settings not in effect');
    expect(calls.some((call) => call.startsWith('create'))).toBe(false);
  }, 120_000);

  it('removes a sandbox that a failed create left registered', () => {
    const { report, calls } = runProof('create-fails');
    expect(report.verdict).toBe('BLOCKED');
    expect(calls.some((call) => call.startsWith('rm --force vocs-iso-'))).toBe(true);
    expect(report.cleanup).toMatchObject({ removed: true });
    expect(calls.at(-1)).toBe('daemon stop');
  }, 120_000);

  it('stops and removes a sandbox that is not isolated as required', () => {
    const { report, calls } = runProof('inspect-mounts');
    expect(report.verdict).toBe('BLOCKED');
    expect(report.notes.join(' ')).toContain('the sandbox has host mounts');
    expect(calls.some((call) => call.startsWith('exec'))).toBe(false);
    expect(report.cleanup).toMatchObject({ removed: true });
  }, 120_000);
});
