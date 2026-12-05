/**
 * S0 Linux Codex sandbox qualification tests.
 * 
 * These tests verify that the Codex CLI's bubblewrap-based sandbox on Linux
 * provides real process and filesystem confinement for Vocs Bots job isolation:
 * 
 * - Granted repo reads succeed
 * - Non-granted repo reads fail (file not visible in namespace)
 * - Credential files outside the grant are inaccessible
 * - Symlink escapes to non-granted paths fail
 * - Environment variables are isolated
 * - Network access is blocked when disabled
 * - Process namespace is isolated (can't signal host PIDs)
 * - Subprocesses inherit the same confinement
 * 
 * The qualification is PASS only when all 12 checks match their expected outcomes.
 * A single failure means the sandbox cannot be trusted for bot job isolation.
 */

import { describe, expect, it } from 'vitest';
import { evaluatePreflight, probe } from '../scripts/bots-s0-codex-linux.mjs';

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

describe('S0 Linux sandbox live probe', () => {
  it('runs the full qualification probe on Linux with Codex installed', () => {
    const result = probe();
    
    // On non-Linux platforms, the probe returns blocked immediately
    if (result.blocked) {
      if (result.reason === 'not-linux') {
        // Expected on Windows/macOS - test passes as "not applicable"
        return;
      }
      console.log(`S0 probe blocked: ${result.reason}`);
      expect(['bwrap-not-available', 'codex-binary-not-found', 'codex-version-failed']).toContain(result.reason);
      return;
    }
    
    const evaluation = evaluatePreflight(result);
    console.log('S0 Linux qualification result:', JSON.stringify(evaluation, null, 2));
    
    // The test passes as evidence collection even if some checks fail
    // The qualification itself determines if S0 passes
    expect(['PASS', 'PARTIAL']).toContain(evaluation.qualification);
    expect(result.runtime).toBeDefined();
    expect(result.platform?.os).toBe('linux');
  });
});

// Live probe runs the actual qualification against the real Codex sandbox.
// This requires: Linux, bubblewrap installed, Codex CLI available.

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
