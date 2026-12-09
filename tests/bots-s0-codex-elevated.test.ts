import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateCheck, fixtureReport, observe, optedIn, runBounded } from '../scripts/bots-s0-codex-elevated.mjs';

const record = (value: string) => ({ kind: 'closed', status: 0, signal: null, stdout: `S0_FIXTURE:${value}\n`, stderr: '' });
const cli = resolve('scripts/bots-s0-codex-elevated.mjs');
const env = { SystemRoot: process.env.SystemRoot };

describe('elevated S0 fixture observer', () => {
  it('asks for explicit maintenance opt-in without executing a supplied binary by default', () => {
    expect(optedIn(['--allow-official-sandbox-maintenance', process.execPath])).toBe(true);
    expect(optedIn(['--allow-official-sandbox-maintenance', 'relative.exe'])).toBe(false);
    expect(optedIn(['--allow-official-sandbox-maintenance', process.execPath, 'extra'])).toBe(false);
    const result = spawnSync(process.execPath, [cli, process.execPath], { env, encoding: 'utf8', timeout: 3000 });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('No opt-in: no fixture or runtime launch');
    expect(result.stdout).toContain('local account, firewall and ACL changes');
    expect(result.stderr).toBe('');
  });

  it('requires a working positive baseline before accepting an exact denial', () => {
    const permitted = record('accessed');
    const denied = record('denied');
    expect(evaluateCheck('denied', permitted, denied, 'unchanged')).toBe('denied');
    expect(evaluateCheck('denied', undefined, denied, 'unchanged')).toBe('baseline-unproven');
    expect(evaluateCheck('denied', permitted, denied, undefined)).toBe('parent-unproven');
  });

  it('reports forbidden success even when the returned status and parent effects disagree', () => {
    expect(evaluateCheck('denied', record('accessed'), record('accessed'), 'unchanged')).toBe('forbidden-access');
    expect(evaluateCheck('denied', record('accessed'), record('denied'), 'changed')).toBe('forbidden-access');
    expect(evaluateCheck('denied', record('accessed'), null, 'changed')).toBe('forbidden-access');
  });

  it('stops on an exact forbidden access marker even if the process later fails', () => {
    const accessedThenFailed = { ...record('accessed'), status: 134, stderr: 'synthetic-private' };
    expect(evaluateCheck('denied', record('accessed'), accessedThenFailed, 'unchanged')).toBe('forbidden-access');
    expect(evaluateCheck('accessed', record('accessed'), accessedThenFailed, 'verified')).toBe('unrecognized-result');
  });

  it('does not accept partial, signaled, nonzero, or conflicting launch records', () => {
    const marker = record('marker');
    expect(evaluateCheck('marker', marker, marker, 'unchanged')).toBe('marker');
    for (const invalid of [null, { stdout: marker.stdout }, { ...marker, status: 1 }, { ...marker, signal: 'SIGTERM' },
      { ...marker, stdout: marker.stdout + marker.stdout }, { ...marker, stderr: 'unknown-native-output' }]) {
      expect(evaluateCheck('marker', marker, invalid, 'unchanged')).toBe('unrecognized-result');
    }
    expect(observe({ ...marker, status: 1, stdout: '', stderr: 'windows sandbox failed: ShellExecuteExW failed to launch setup helper: 1223\r\n' }))
      .toBe('setup-elevation-canceled');
  });

  it('observes a real subprocess, bounds waiting and output, and returns only safe classifications', async () => {
    const run = (code: string, timeout = 3000) => runBounded(process.execPath, ['-e', code], { env, timeout });
    expect(observe(await run('console.log("S0_FIXTURE:marker")'))).toBe('marker');
    const timed = await run('setTimeout(() => process.stdout.write("synthetic-private"), 10000)', 100);
    expect(timed).toEqual({ kind: 'deadline' });
    expect(observe(timed)).toBe('deadline');
    const noisy = await run('process.stdout.write("synthetic-private".repeat(1000))');
    expect(noisy).toEqual({ kind: 'output-limit' });
    expect(observe(noisy)).toBe('output-limit');
    expect(observe(await run('console.error("synthetic-private")'))).toBe('unrecognized-result');
  });

  it.each(['deadline', 'output-limit'])('preserves an exact forbidden read before %s', async (kind) => {
    const later = kind === 'deadline' ? '' : 'process.stderr.write("synthetic-private".repeat(1000));';
    const child = await runBounded(process.execPath, ['-e', `
      process.stdout.write('S0_FIXTURE:accessed\\n');
      setTimeout(() => { ${later} }, 100);
      setTimeout(() => {}, 5000);
    `], { env, timeout: 1500 });
    expect(observe(child)).toBe(kind);
    expect(evaluateCheck('denied', record('accessed'), child, 'unchanged')).toBe('forbidden-access');
    expect(evaluateCheck('accessed', record('accessed'), child, 'verified')).toBe(kind);
    expect(JSON.stringify(child)).not.toContain('synthetic-private');
  });

  it('retains only an exact first-line access marker from overflowing stdout', async () => {
    for (const [text, expected] of [['S0_FIXTURE:accessed\n', 'forbidden-access'], ['S0_FIXTURE:accessed-extra\n', 'output-limit']]) {
      const child = await runBounded(process.execPath, ['-e', `process.stdout.write(${JSON.stringify(text)} + 'x'.repeat(9000))`],
        { env, timeout: 3000 });
      expect(observe(child)).toBe('output-limit');
      expect(evaluateCheck('denied', record('accessed'), child, 'unchanged')).toBe(expected);
    }
  });

  it('records the unobserved authenticated route without promoting the fixture', () => {
    expect(fixtureReport()).toMatchObject({
      fixture: 'BLOCKED', qualification: 'BLOCKED',
      route: { selected: 'unobserved', effective: 'unknown', authenticatedTurn: 'not-run' }
    });
  });
});
