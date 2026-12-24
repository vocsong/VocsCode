/** Readiness copy is shared by New Session and Settings, so its rules are pinned here once. */
import { PI_SDK_COMPATIBLE_VERSION } from '../resources/pi/sdk-version.mjs';
import { describe, expect, it } from 'vitest';
import { harnessPinned, setupReadiness } from '../src/shared/setup-steps';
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
    const fromPath = ready('pi', { ...cli, piSdk: { compatible: false, required: PI_SDK_COMPATIBLE_VERSION, version: '0.85.1', source: 'pi' } }, models, true);
    expect(fromPath).toMatchObject({ summary: 'Needs install', next: { id: 'install', action: { kind: 'install', id: 'pi-sdk', label: `Install Pi SDK ${PI_SDK_COMPATIBLE_VERSION}` } } });
    expect(fromPath.next?.detail).toMatch(new RegExp(String.raw`Your Pi is 0\.85\.1; Pi SDK mode needs ${PI_SDK_COMPATIBLE_VERSION.replaceAll('.', '\\.')}.*your Pi CLI stays as it is`));
    expect(ready('pi', { ...cli, piSdk: { compatible: false, required: PI_SDK_COMPATIBLE_VERSION, source: 'settings', path: '/nope' } }, models, true).next?.detail)
      .toMatch(/path in Settings isn’t a Pi SDK install.*clears that path/);
    expect(ready('pi', { ...cli, piSdk: { compatible: false, required: PI_SDK_COMPATIBLE_VERSION } }, models, true).next?.detail).toBe(`Pi SDK mode needs Pi ${PI_SDK_COMPATIBLE_VERSION}. Vocs Code installs it in its own folder.`);
    expect(ready('pi', { ...cli, piSdk: { compatible: true, required: PI_SDK_COMPATIBLE_VERSION, version: PI_SDK_COMPATIBLE_VERSION, source: 'app-runtime' } }, models, true)).toMatchObject({ summary: 'Ready' });
    expect(ready('pi', cli, models, true).steps[0]).toMatchObject({ state: 'checking' });
    // The CLI card ignores the SDK's state.
    expect(ready('pi', { ...cli, piSdk: { compatible: false, required: PI_SDK_COMPATIBLE_VERSION, source: 'pi' } })).toMatchObject({ summary: 'Ready' });
  });

  it('distinguishes agent-owned sign-in from retirement even with stale availability', () => {
    expect(ready('acp', { available: true, authenticated: 'unknown' })).toMatchObject({ summary: 'Sign-in at start', tone: 'neutral' });
    expect(ready('acp', { available: true, authenticated: 'unknown' }).next).toBeUndefined();
    expect(ready('native', { available: true, authenticated: 'unknown' }, { loading: false, count: 0 })).toEqual({ summary: 'Retired', steps: [], tone: 'neutral' });
    expect(setupReadiness({ harness: 'native', name: 'Native' })).toEqual({ summary: 'Retired', steps: [], tone: 'neutral' });
  });

  it('keeps install and sign-in results visible while a model list loads, and waits for the install check', () => {
    expect(ready('claude', { available: true, authenticated: true }, { loading: true, count: 0 })).toMatchObject({ summary: 'Ready' });
    const pending = setupReadiness({ harness: 'claude', name: 'Claude', catalog: { loading: false, count: 0, error: 'stale' } });
    expect(pending.summary).toBe('Checking…');
    expect(pending.steps.map((s) => s.state)).toEqual(['checking', 'checking', 'checking']);
  });
});

describe('setupReadiness after review', () => {
  const signedIn = { available: true, authenticated: true } as const;
  it('treats an SDK the worker rejects as an install problem, even with a compatible manifest', () => {
    const av = { ...signedIn, piSdk: { compatible: true, required: PI_SDK_COMPATIBLE_VERSION, version: PI_SDK_COMPATIBLE_VERSION, source: 'settings' as const, path: '/broken', configured: '/broken' } };
    const r = setupReadiness({ harness: 'pi', name: 'Pi SDK', sdk: true, availability: av, catalog: { loading: false, count: 0, error: `The selected installation does not provide the supported Pi ${PI_SDK_COMPATIBLE_VERSION} SDK. Install the Pi SDK from New Session or Settings → Harnesses, or start a separate Pi CLI (RPC) session.` } });
    expect(r).toMatchObject({ summary: 'Needs install', next: { id: 'install', action: { kind: 'install', id: 'pi-sdk', replacesSdkPath: '/broken' } } });
    expect(r.next?.detail).toMatch(/path in Settings couldn’t start/);
  });

  it('shows the real catalog error, and calls listed fallbacks unverified rather than missing', () => {
    expect(setupReadiness({ harness: 'pi', name: 'Pi SDK', sdk: true, availability: { ...signedIn, piSdk: { compatible: true, required: PI_SDK_COMPATIBLE_VERSION } }, catalog: { loading: false, count: 0, error: 'Pi SDK mode requires Node.js 22.19 or later.' } }))
      .toMatchObject({ summary: 'No models', next: { detail: 'Pi SDK mode requires Node.js 22.19 or later.' } });
    const fallback = setupReadiness({ harness: 'claude', name: 'Claude', availability: signedIn, catalog: { loading: false, count: 2, error: 'Discovery failed.' } });
    expect(fallback.summary).toBe('Models unverified');
    expect(fallback.next?.detail).toMatch(/saved suggestions.*Discovery failed\./);
  });

  it('never offers an installer a pinned path or bundled-only runtime would override', () => {
    const missing = { available: false, detail: 'Not found.' };
    expect(setupReadiness({ harness: 'codex', name: 'Codex', availability: missing, pinned: true }).next?.action).toEqual({ kind: 'path', label: 'Check the path' });
    expect(harnessPinned({ binaries: { codex: ' C:/x ' }, claude: { runtime: 'auto' }, codex: { runtime: 'auto' } } as never, 'codex-exec')).toBe(true);
    expect(harnessPinned({ binaries: {}, claude: { runtime: 'bundled' }, codex: { runtime: 'auto' } } as never, 'claude')).toBe(true);
    expect(harnessPinned({ binaries: {}, claude: { runtime: 'auto' }, codex: { runtime: 'auto' } } as never, 'claude')).toBe(false);
  });

  it('links to the Antigravity installer and does not check DeepSeek Harness for another ACP agent', () => {
    expect(setupReadiness({ harness: 'antigravity', name: 'Antigravity', availability: { available: false } }).next?.action).toMatchObject({ kind: 'link', label: 'Get the Antigravity CLI' });
    const vocsHarness = { harness: 'vocs-harness', name: 'Vocs Harness' } as const;
    expect(setupReadiness({ ...vocsHarness, availability: { available: false } }).next?.action).toMatchObject({ kind: 'link', label: 'Get Vocs Harness' });
    // It signs in with provider keys, so the step says where they go rather than opening a login.
    expect(setupReadiness({ ...vocsHarness, availability: { available: true, authenticated: false } })).toMatchObject({ summary: 'Needs sign-in', next: { id: 'signin', detail: expect.stringMatching(/provider API key/), action: { kind: 'recheck' } } });
    expect(setupReadiness({ ...vocsHarness, availability: { available: true, authenticated: true }, catalog: { loading: false, count: 3 } }).summary).toBe('Ready');
    const other = setupReadiness({ harness: 'acp', name: 'ACP Agent', availability: { available: false, detail: 'dsh not found.' }, acpCommand: 'my-agent' });
    expect(other).toMatchObject({ summary: 'Sign-in at start' });
    expect(other.next).toBeUndefined();
    expect(setupReadiness({ harness: 'acp', name: 'ACP Agent', availability: { available: false }, acpCommand: 'dsh' }).next?.action).toMatchObject({ kind: 'install', id: 'dsh' });
  });
});
