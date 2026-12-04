import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluatePreflight } from '../scripts/bots-s0-codex-windows.mjs';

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
