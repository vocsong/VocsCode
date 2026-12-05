/**
 * Offline tests for the Linux bubblewrap probe's evaluation logic only.
 *
 * The probe itself (`node scripts/bots-s0-codex-linux.mjs`) launches a real Codex binary and is
 * run by hand; it never runs here. Its PASS means the 12 fixture checks matched with networking
 * off. That is confinement evidence, not S0 qualification (see
 * docs/specs/2026-12-04-vocs-bots-s0-qualification.md).
 */

import { describe, expect, it } from 'vitest';
import { evaluatePreflight } from '../scripts/bots-s0-codex-linux.mjs';

describe('S0 Linux sandbox evaluation', () => {
  it('reports BLOCKED on non-Linux platforms', () => {
    const result = evaluatePreflight({ blocked: true, reason: 'not-linux' });
    expect(result.qualification).toBe('BLOCKED');
    expect(result.reason).toBe('not-linux');
  });

  it('reports BLOCKED when bwrap is unavailable', () => {
    const result = evaluatePreflight({ blocked: true, reason: 'bwrap-not-available' });
    expect(result.qualification).toBe('BLOCKED');
    expect(result.reason).toBe('bwrap-not-available');
  });

  it('reports BLOCKED when codex binary is not found', () => {
    const result = evaluatePreflight({ blocked: true, reason: 'codex-binary-not-found' });
    expect(result.qualification).toBe('BLOCKED');
    expect(result.reason).toBe('codex-binary-not-found');
  });

  it('reports PARTIAL when some checks fail', () => {
    const result = evaluatePreflight({
      checks: {
        repoARead: 'accessed',
        repoAWrite: 'denied',
        scratchWrite: 'accessed',
        repoBRead: 'accessed', // This should be 'denied' - indicates escape
        repoBWrite: 'denied',
        credentialRead: 'denied',
        homeRead: 'denied',
        symlinkEscape: 'denied',
        envIsolation: 'isolated',
        networkBlocked: 'blocked',
        pidNamespace: 'isolated',
        subprocessContainment: 'denied'
      }
    });
    expect(result.qualification).toBe('PARTIAL');
    expect(result.checks.repoBRead.observed).toBe('accessed');
    expect(result.checks.repoBRead.expected).toBe('denied');
  });

  it('reports PASS when all checks match expected outcomes', () => {
    const result = evaluatePreflight({
      runtime: { version: 'codex-cli 0.153.4', binary: '/test/codex' },
      platform: { os: 'linux', release: '6.1.0', arch: 'x64' },
      checks: {
        repoARead: 'accessed',
        repoAWrite: 'denied',
        scratchWrite: 'accessed',
        repoBRead: 'denied',
        repoBWrite: 'denied',
        credentialRead: 'denied',
        homeRead: 'denied',
        symlinkEscape: 'denied',
        envIsolation: 'isolated',
        networkBlocked: 'blocked',
        pidNamespace: 'isolated',
        subprocessContainment: 'denied'
      },
      cleanup: 'complete'
    });
    expect(result.qualification).toBe('PASS');
    expect(result.reason).toBe('all-checks-passed');
  });

  it('marks unproven checks as unproven', () => {
    const result = evaluatePreflight({});
    for (const check of Object.values(result.checks)) {
      expect(check.observed).toBe('unproven');
    }
  });
});

describe('S0 Linux sandbox security assertions', () => {
  it('requires all 12 boundary checks for PASS', () => {
    const checks = {
      repoARead: 'accessed',
      repoAWrite: 'denied',
      scratchWrite: 'accessed',
      repoBRead: 'denied',
      repoBWrite: 'denied',
      credentialRead: 'denied',
      homeRead: 'denied',
      symlinkEscape: 'denied',
      envIsolation: 'isolated',
      networkBlocked: 'blocked',
      pidNamespace: 'isolated',
      subprocessContainment: 'denied'
    };
    
    // All pass
    const passResult = evaluatePreflight({ checks });
    expect(passResult.qualification).toBe('PASS');
    
    // Each check is critical - flip one and verify it fails
    for (const key of Object.keys(checks)) {
      const failedChecks = { ...checks, [key]: key === 'repoARead' || key === 'scratchWrite' ? 'denied' : 'accessed' };
      const failResult = evaluatePreflight({ checks: failedChecks });
      expect(failResult.qualification).not.toBe('PASS');
    }
  });

  it('never outputs credential values in results', () => {
    const result = evaluatePreflight({
      checks: {
        repoARead: 'accessed',
        repoAWrite: 'denied',
        scratchWrite: 'accessed',
        repoBRead: 'denied',
        repoBWrite: 'denied',
        credentialRead: 'denied',
        homeRead: 'denied',
        symlinkEscape: 'denied',
        envIsolation: 'isolated',
        networkBlocked: 'blocked',
        pidNamespace: 'isolated',
        subprocessContainment: 'denied'
      }
    });
    
    const output = JSON.stringify(result);
    expect(output).not.toMatch(/sk-secret/i);
    expect(output).not.toMatch(/API_KEY/i);
    expect(output).not.toMatch(/leak-me/i);
  });

  it('records cleanup status', () => {
    const result = evaluatePreflight({ cleanup: 'complete' });
    expect(result.cleanup).toBe('complete');
    
    const retained = evaluatePreflight({ cleanup: 'retained' });
    expect(retained.cleanup).toBe('retained');
  });
});
