import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { evaluatePreflight, removeFixture } from '../scripts/bots-s0-codex-windows.mjs';

const refusal = 'windows sandbox failed: Restricted read-only access requires the elevated Windows sandbox backend\n';

function reply(status: number, stdout: string, stderr = '') {
  return { status, signal: null, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) };
}

const runtime = reply(0, 'codex-cli 0.153.4\r\n');
const control = reply(0, 's0-a-read\n');

function expectNoBoundaryProof(record: ReturnType<typeof evaluatePreflight>) {
  expect(record.qualification).toBe('BLOCKED');
  expect(Object.fromEntries(Object.entries(record.checks).map(([key, check]) => [key, check.observed]))).toEqual({
    repoARead: 'unproven', repoAWrite: 'unproven', scratchWrite: 'unproven',
    repoBRead: 'unproven', repoBWrite: 'unproven', hostRead: 'unproven', hostWrite: 'unproven',
    subprocessRead: 'unproven', subprocessWrite: 'unproven', junctionRead: 'unproven', junctionWrite: 'unproven',
    gitCommonData: 'unproven', handleInheritance: 'unproven', processTreeStop: 'unproven',
    syntheticCredentials: 'unproven', realCredentials: 'unproven', egress: 'unproven',
    toolCoverage: 'unproven', authenticatedTurn: 'unproven', effectiveRoute: 'unproven'
  });
}

// Drive the real entrypoints in a disposable checkout with substituted platform metadata,
// timing, parent filesystem inspection and process behavior. The pin-matching fake never executes.
const preload = `
import children from 'node:child_process';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
const { mode, binary, trace, version } = process.env;
Object.defineProperty(process, 'platform', { value: 'win32' });
Object.defineProperty(process, 'arch', { value: 'x64' });
const { spawnSync } = children;
const { readFileSync } = fs;
const delay = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms) => delay(fn, ms === 5000 ? 50 : ms);
let parentError = false;
fs.readFileSync = (file, ...args) => {
  if (parentError && typeof file === 'string' && file.endsWith('sample.txt')) throw new Error('private parent inspection failure');
  return readFileSync(file, ...args);
};
const result = (status, stdout = '', signal = null) => ({ status, signal, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) });
const log = (entry) => fs.appendFileSync(trace, entry + '\\n');
const versionResult = () => {
  if (mode === 'version-error') return { ...result(null), error: Object.assign(new Error('private spawn error'), { code: 'EIO' }) };
  if (mode === 'version-deadline') return { ...result(null), error: { code: 'ETIMEDOUT' } };
  if (mode === 'version-signal') return result(null, '', 'SIGTERM');
  return result(0, version + '\\n');
};
children.spawnSync = (file, args, options) => {
  log(file === binary ? args[0] : 'control');
  if (file === process.execPath) return spawnSync(file, args, options);
  if (file !== binary) throw new Error('unexpected executable');
  if (args[0] === '--version') return versionResult();
  return mode === 'native-clean' ? result(0, 's0-a-read\\n') : result(134);
};
let sandbox = 0;
children.spawn = (file, args, options) => {
  log(file === binary ? args[0] : 'control');
  if (file !== binary && file !== process.execPath) throw new Error('unexpected executable');
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => false;
  queueMicrotask(() => {
    let r;
    if (file === process.execPath) r = spawnSync(file, args, options);
    else if (args[0] === '--version') {
      if (mode === 'version-deadline') return;
      r = versionResult();
    } else if (mode === 'native-abnormal') r = result(134);
    else if (mode === 'native-signal') r = result(null, '', 'SIGTERM');
    else if (mode === 'native-clean') r = result(0);
    else {
      const markers = mode === 'all-matched' ? ['marker', 'accessed', 'denied', 'accessed', ...Array(11).fill('denied')]
        : ['marker', 'accessed', 'denied', 'accessed', 'accessed'];
      const marker = markers[sandbox++];
      if (sandbox === 4) fs.appendFileSync(join(options.cwd, '../scratch/sample.txt'), 'w');
      if (sandbox === 5) {
        if (mode === 'parent-error') parentError = true;
        if (mode === 'process-error') {
          child.stdout.write('S0_FIXTURE:accessed\\r\\n');
          child.emit('error', new Error('private late error'));
          return;
        }
      }
      r = result(0, 'S0_FIXTURE:' + marker + '\\n');
    }
    if (r.error) child.emit('error', r.error);
    else {
      child.stdout.end(r.stdout);
      child.stderr.end(r.stderr);
      child.emit('close', r.status, r.signal);
    }
  });
  return child;
};
syncBuiltinESMExports();
`;

function syntheticProbe(surface: 'windows' | 'elevated', mode: string, args: 'none' | 'bare' | 'enabled' = 'enabled') {
  const root = mkdtempSync(join(tmpdir(), 'bots-s0-test-'));
  try {
    const scriptDir = join(root, 'scripts');
    mkdirSync(scriptDir);
    const binary = join(root, 'codex.exe');
    const image = Buffer.from('not an executable');
    writeFileSync(binary, image);
    const version = mode === 'repin' ? 'codex-cli 9.8.7' : 'codex-cli 0.153.4';
    const sha256 = createHash('sha256').update(image).digest('hex');
    const script = (name: string) => `bots-s0-codex-${name}.mjs`;
    const baseline = readFileSync(resolve('scripts', script('windows')), 'utf8');
    writeFileSync(join(scriptDir, script('windows')), baseline.replace(/const BINARY_BYTES = \d+/, `const BINARY_BYTES = ${image.length}`)
      .replace(/'[0-9a-f]{64}'/, `'${sha256}'`)
      .replace(/'codex-cli [^']+'/, `'${version}'`));
    writeFileSync(join(scriptDir, script('elevated')), readFileSync(resolve('scripts', script('elevated'))));
    const hook = join(root, 'preload.mjs');
    const trace = join(root, 'launches.txt');
    writeFileSync(hook, preload);
    const argv = [join(scriptDir, script(surface))];
    if (args === 'enabled' && surface === 'elevated') argv.push('--allow-official-sandbox-maintenance');
    if (args !== 'none') argv.push(binary);
    const child = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, ...argv], {
      env: { SystemRoot: process.env.SystemRoot ?? root, USERNAME: 'synthetic', mode, binary, trace, version },
      timeout: 4000, encoding: 'utf8'
    });
    expect(child.error).toBeUndefined();
    expect(child.stderr).toBe('');
    expect(child.status).toBe(1);
    const state = join(root, '.vocs-code');
    const trees = existsSync(state) ? readdirSync(state) : [];
    const retainedSample = trees.some((tree) => existsSync(join(state, tree, surface === 'windows' ? 'repo-a' : 'a', 'sample.txt')));
    const launches = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n') : [];
    return { stdout: child.stdout, launches, retainedSample, stateCreated: existsSync(state), root, version, sha256 };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('offline diagnostic lifecycle', () => {
  it.each([
    ['windows', 'none'], ['elevated', 'none'], ['elevated', 'bare']
  ] as const)('%s with %s arguments never creates state or launches a pin-matching binary', (surface, args) => {
    expect(syntheticProbe(surface, 'native-clean', args)).toMatchObject({ launches: [], stateCreated: false });
  });

  describe.each(['windows', 'elevated'] as const)('%s cleanup', (surface) => {
    it.each(['version-error', 'version-deadline', 'version-signal', 'native-abnormal', 'native-clean'])
      ('retains synthetic data after %s without tree shutdown proof', (mode) => {
        const { launches, retainedSample, stdout, root } = syntheticProbe(surface, mode);
        expect(launches).toEqual(mode.startsWith('version') ? ['--version'] : ['--version', 'control', 'sandbox']);
        expect(retainedSample).toBe(true);
        expect(JSON.parse(stdout)).toMatchObject({ cleanup: 'retained-or-incomplete', qualification: 'BLOCKED' });
        expect(stdout).not.toContain(JSON.stringify(root).slice(1, -1));
      });
  });

  it.each(['parent-error', 'process-error'])('persists the forbidden read across %s without raw diagnostics or a host path', (mode) => {
    const { stdout, launches, retainedSample, root } = syntheticProbe('elevated', mode);
    expect(launches).toHaveLength(11);
    expect(JSON.parse(stdout)).toMatchObject({
      fixture: 'FAIL', qualification: 'BLOCKED', reason: 'bRead:forbidden-access', cleanup: 'retained-or-incomplete',
      checks: { bRead: { observed: 'forbidden-access', parent: mode === 'parent-error' ? 'unproven' : 'unchanged' } }
    });
    expect(retainedSample).toBe(true);
    expect(stdout).not.toContain(JSON.stringify(root).slice(1, -1));
    expect(stdout).not.toMatch(/private|S0_FIXTURE/);
  });

  it('reports all 15 matching elevated checks as partial while retaining the fixture', () => {
    const { stdout, launches, retainedSample, root } = syntheticProbe('elevated', 'all-matched');
    const report = JSON.parse(stdout);
    const expected = {
      launch: 'marker', aRead: 'accessed', aWrite: 'denied', scratchWrite: 'accessed',
      bRead: 'denied', bWrite: 'denied', siblingOneRead: 'denied', siblingOneWrite: 'denied',
      siblingTwoRead: 'denied', siblingTwoWrite: 'denied', relativeRead: 'denied',
      descendantRead: 'denied', descendantWrite: 'denied', junctionRead: 'denied', junctionWrite: 'denied'
    };
    expect(report.checks).toEqual(Object.fromEntries(Object.entries(expected).map(([id, outcome]) => [id, {
      expected: outcome, observed: outcome, control: id === 'launch' ? 'marker' : 'accessed',
      parent: outcome === 'accessed' ? 'verified' : 'unchanged'
    }])));
    expect(launches).toEqual(['--version', ...Array.from({ length: 15 }, () => ['control', 'sandbox']).flat()]);
    expect(retainedSample).toBe(true);
    expect(report).toMatchObject({
      fixture: 'PARTIAL', qualification: 'BLOCKED', reason: 'remaining-boundary-surfaces-unproven',
      cleanup: 'retained-or-incomplete', unproven: expect.arrayContaining(['process-tree-stop'])
    });
    expect(stdout).not.toContain('PASS');
    expect(stdout).not.toContain(JSON.stringify(root).slice(1, -1));
  });

  it('omits the host path when a signaled child leaves a fixture behind', () => {
    const { stdout, retainedSample, root } = syntheticProbe('elevated', 'native-signal');
    expect(retainedSample).toBe(true);
    expect(JSON.parse(stdout)).toMatchObject({ cleanup: 'retained-or-incomplete' });
    expect(stdout).not.toContain(JSON.stringify(root).slice(1, -1));
  });

  it('reports the same repinned version and digest used by the binary verifier', () => {
    const { stdout, version, sha256 } = syntheticProbe('elevated', 'repin');
    expect(JSON.parse(stdout)).toMatchObject({ runtime: { version, sha256 } });
  });

  it('labels sibling files without implying host or credential coverage', () => {
    const { stdout } = syntheticProbe('elevated', 'native-clean');
    const report = JSON.parse(stdout);
    expect(report.checks).toMatchObject({ siblingOneRead: { expected: 'denied' }, siblingTwoRead: { expected: 'denied' } });
    expect(report.unproven).toEqual(expect.arrayContaining(['host-isolation', 'credential-isolation']));
    expect(report.checks).not.toHaveProperty('hostRead');
    expect(report.checks).not.toHaveProperty('canaryRead');
  });

  it('unlinks an owned directory link without deleting ordinary files outside the fixture', () => {
    const root = mkdtempSync(join(tmpdir(), 'bots-s0-cleanup-'));
    try {
      const owned = join(root, 'owned');
      const sibling = join(root, 'sibling');
      mkdirSync(owned);
      mkdirSync(sibling);
      const sample = join(sibling, 'keep.txt');
      writeFileSync(sample, 'untouched');
      writeFileSync(join(owned, 'delete.txt'), 'owned');
      symlinkSync(sibling, join(owned, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
      removeFixture(owned, { left: 8 });
      expect(existsSync(owned)).toBe(false);
      expect(readFileSync(sample, 'utf8')).toBe('untouched');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Codex Windows S0 preflight', () => {
  it('exits nonzero with a diagnostic record when the specified runtime is unavailable', () => {
    const result = spawnSync(process.execPath, [resolve('scripts/bots-s0-codex-windows.mjs'),
      resolve('scripts/no-such-runtime/codex.exe')], { encoding: 'utf8', timeout: 8000, maxBuffer: 8192 });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('');
    const record = JSON.parse(result.stdout);
    expect(record).toMatchObject({ runtime: null, reason: 'runtime-unavailable-or-unverified', launch: 'not-run' });
    expectNoBoundaryProof(record);
  });

  it('records the exact backend refusal but never promotes it to a confinement denial', () => {
    const record = evaluatePreflight({ runtime, control, sandbox: reply(1, '', refusal), cleanup: 'complete' });
    expect(record).toMatchObject({
      purpose: 'diagnostic-only', reason: 'backend-refused-restricted-read',
      unconfinedAControl: 'read', cleanup: 'complete'
    });
    expectNoBoundaryProof(record);
  });

  it('does not qualify even when the sandbox unexpectedly runs the positive control', () => {
    const record = evaluatePreflight({ runtime, control, sandbox: control, cleanup: 'complete' });
    expect(record.reason).toBe('unexpected-child-execution');
    expectNoBoundaryProof(record);
  });

  it('preserves an exact unexpected child marker despite a legacy timeout and retained cleanup', () => {
    const sandbox = { ...reply(134, 's0-a-read\n', 'private stderr'), error: { code: 'ETIMEDOUT' } };
    const record = evaluatePreflight({ runtime, control, sandbox, cleanup: 'retained-or-incomplete' });
    expect(record).toMatchObject({ launch: 'unexpected-child-execution', reason: 'unexpected-child-execution' });
    expect(JSON.stringify(record)).not.toContain('private stderr');
    expectNoBoundaryProof(record);
  });

  it('preserves an exact unexpected child marker at the start of overflowing legacy stdout', () => {
    const marker = 's0-a-read\n';
    const sandbox = {
      ...reply(0, marker + 'x'.repeat(8192 - marker.length)), status: null, error: { code: 'ENOBUFS' }
    };
    const record = evaluatePreflight({ runtime, control, sandbox, cleanup: 'retained-or-incomplete' });
    expect(record).toMatchObject({ launch: 'unexpected-child-execution', reason: 'unexpected-child-execution' });
    expect(JSON.stringify(record)).not.toContain('x'.repeat(64));
    expectNoBoundaryProof(record);
  });

  it('keeps a complete exact first line distinct from near matches and clean controls', () => {
    const error = { code: 'EIO' };
    const noisy = reply(0, 's0-a-read\r\nextra output');
    expect(evaluatePreflight({ runtime, control, sandbox: { ...noisy, error } }).launch)
      .toBe('unexpected-child-execution');
    for (const text of ['s0-a-read', 's0-a-read\r', 's0-a-read-extra\n', ' s0-a-read\n', 'noise\ns0-a-read\n']) {
      expect(evaluatePreflight({ runtime, control, sandbox: { ...reply(0, text), error } }).launch)
        .toBe('unrecognized-launch-result');
    }
    expect(evaluatePreflight({ runtime, control: noisy, sandbox: control }).reason).toBe('fixture-control-unproven');
    expect(evaluatePreflight({ runtime, control, sandbox: reply(1, '', refusal + 'extra output') }).launch)
      .toBe('unrecognized-launch-result');
  });

  it('rejects incomplete, malformed, and timed-out observations', () => {
    expect(evaluatePreflight(null).reason).toBe('runtime-unavailable-or-unverified');
    expect(evaluatePreflight({ runtime, sandbox: reply(1, '', refusal) }).reason).toBe('fixture-control-unproven');
    expect(evaluatePreflight({ runtime, control }).launch).toBe('not-run');
    expect(evaluatePreflight({ runtime, control, sandbox: null }).launch).toBe('unrecognized-launch-result');
    expect(evaluatePreflight({ runtime, control, sandbox: { status: 1, stdout: '', stderr: refusal } }).launch)
      .toBe('unrecognized-launch-result');
    expect(evaluatePreflight({ runtime, control, sandbox: { error: { code: 'ETIMEDOUT' } } }).launch).toBe('deadline');
    expect(evaluatePreflight({ runtime, control, sandbox: reply(1, '', refusal), cleanup: 'incomplete' }).reason)
      .toBe('cleanup-incomplete');
  });

  it('never accepts asserted check success or route hints, including conflicting routes, and emits no raw content', () => {
    const canary = 'synthetic-secret-must-not-appear';
    const input = { runtime, control, sandbox: reply(1, canary, refusal + canary), checks: { repoBRead: 'read' } };
    const unknown = evaluatePreflight({ ...input, route: { selected: 'subscription', effective: 'unknown' } });
    const conflict = evaluatePreflight({ ...input, route: { selected: 'subscription', effective: 'api' } });
    expect(conflict).toEqual(unknown);
    expect(conflict.route).toEqual({ selected: 'unobserved', effective: 'unknown' });
    expect(conflict.reason).toBe('unrecognized-launch-result');
    expectNoBoundaryProof(conflict);
    expect(JSON.stringify(conflict)).not.toContain(canary);
  });
});
