/** Readiness copy is shared by New Session and Settings, so its rules are pinned here once. */
import { describe, expect, it } from 'vitest';
import { setupReadiness } from '../src/shared/setup-steps';
import type { HarnessAvailability, HarnessId } from '../src/shared/types';

const models = { loading: false, count: 3 };
const ready = (harness: HarnessId, availability: HarnessAvailability, catalog = models, sdk = false) =>
  setupReadiness({ harness, name: harness, sdk, availability, catalog });

describe('setupReadiness', () => {
  it.each(['claude', 'codex', 'codex-exec', 'pi', 'antigravity', 'cursor'] as const)('never calls %s ready while its sign-in is unconfirmed', (harness) => {
    for (const authenticated of ['unknown', undefined] as const) {
      const r = ready(harness, { available: true, authenticated });
      expect(r.summary).toBe('Sign-in unconfirmed');
      expect(r.next?.action).toMatchObject({ kind: 'login' });
    }
  });

  it('offers exactly one next action, starting with the earliest unfinished step', () => {
    const r = ready('codex', { available: false, detail: 'codex not found.' }, { loading: false, count: 0 });
    expect(r).toMatchObject({ summary: 'Needs install', tone: 'red', next: { id: 'install', action: { kind: 'install', id: 'codex' } } });
    expect(r.steps.filter((s) => s.state === 'todo').map((s) => s.id)).toEqual(['install']);
    expect(ready('claude', { available: true, authenticated: false })).toMatchObject({ summary: 'Needs sign-in', next: { action: { kind: 'login', id: 'claude', label: 'Sign in with Claude' } } });
    expect(ready('claude', { available: true, authenticated: true }, { loading: false, count: 0 })).toMatchObject({ summary: 'No models', next: { id: 'models', action: { kind: 'recheck' } } });
    expect(ready('claude', { available: true, authenticated: true, authMethod: 'subscription' })).toMatchObject({ summary: 'Ready', tone: 'green' });
  });

  it('checks the Pi SDK card against the SDK it would load, not the Pi CLI', () => {
    const cli = { available: true, version: '0.85.1', authenticated: true } as const;
    const fromPath = ready('pi', { ...cli, piSdk: { compatible: false, required: '0.87.0', version: '0.85.1', source: 'pi' } }, models, true);
    expect(fromPath).toMatchObject({ summary: 'Needs install', next: { id: 'install', action: { kind: 'install', id: 'pi-sdk', label: 'Install Pi SDK 0.87.0' } } });
    expect(fromPath.next?.detail).toMatch(/Your Pi is 0\.85\.1; Pi SDK mode needs 0\.87\.0.*your Pi CLI stays as it is/);
    expect(ready('pi', { ...cli, piSdk: { compatible: false, required: '0.87.0', source: 'settings', path: '/nope' } }, models, true).next?.detail)
      .toMatch(/path in Settings isn’t a Pi SDK install.*clears that path/);
    expect(ready('pi', { ...cli, piSdk: { compatible: false, required: '0.87.0' } }, models, true).next?.detail).toBe('Pi SDK mode needs Pi 0.87.0. Vocs Code installs it in its own folder.');
    expect(ready('pi', { ...cli, piSdk: { compatible: true, required: '0.87.0', version: '0.87.0', source: 'app-runtime' } }, models, true)).toMatchObject({ summary: 'Ready' });
    expect(ready('pi', cli, models, true).steps[0]).toMatchObject({ state: 'checking' });
    // The CLI card ignores the SDK's state.
    expect(ready('pi', { ...cli, piSdk: { compatible: false, required: '0.87.0', source: 'pi' } })).toMatchObject({ summary: 'Ready' });
  });

  it('describes agents that own their sign-in or need an API key in plain terms', () => {
    expect(ready('acp', { available: true, authenticated: 'unknown' })).toMatchObject({ summary: 'Sign-in at start', tone: 'neutral' });
    expect(ready('acp', { available: true, authenticated: 'unknown' }).next).toBeUndefined();
    expect(ready('native', { available: true, authenticated: 'unknown' }, { loading: false, count: 0 })).toMatchObject({ summary: 'Needs an API key', next: { action: { kind: 'providers', label: 'Add an API key' } } });
    expect(setupReadiness({ harness: 'native', name: 'Native', availability: { available: true, authenticated: 'unknown' } })).toMatchObject({ summary: 'Built in' });
  });

  it('keeps install and sign-in results visible while a model list loads, and waits for the install check', () => {
    expect(ready('claude', { available: true, authenticated: true }, { loading: true, count: 0 })).toMatchObject({ summary: 'Ready' });
    const pending = setupReadiness({ harness: 'claude', name: 'Claude', catalog: { loading: false, count: 0, error: 'stale' } });
    expect(pending.summary).toBe('Checking…');
    expect(pending.steps.map((s) => s.state)).toEqual(['checking', 'checking', 'checking']);
  });
});
