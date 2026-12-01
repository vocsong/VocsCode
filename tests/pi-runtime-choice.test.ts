import { expect, test } from 'vitest';
import { selectPiRuntime } from '../src/main/harness/pi-runtime';
import { normalizeSettings } from '../src/main/settings';
import { sessionHarnessShort, sessionTitleText } from '../src/shared/session-title';
import type { PiRuntime } from '../src/shared/types';

const cli = { path: '/selected/pi-wrapper', source: 'settings' as const };
const runtime = { resolve: () => cli, resource: (...parts: string[]) => parts.join('/') };

test('a Pi session without an SDK opt-in resolves the selected CLI, with no runtime setting', () => {
  expect(selectPiRuntime({}, runtime)).toEqual({ mode: 'cli', bin: cli });
});

test('old global settings and unknown session choices do not opt into the SDK', () => {
  const legacy = { extraArgs: ['--no-skills'], runtime: 'sdk' };
  const { pi } = normalizeSettings({ pi: legacy });
  expect(pi).toEqual({ extraArgs: ['--no-skills'] });
  for (const choice of ['cli', 'unknown'] as PiRuntime[]) {
    expect(selectPiRuntime(pi, runtime, choice)).toEqual({ mode: 'cli', bin: cli });
  }
  expect(selectPiRuntime(pi, runtime, 'sdk').mode).toBe('sdk');
});

test('sdkPath preserves in-progress spaces while typing and drops empty strings', () => {
  expect(normalizeSettings({ pi: { extraArgs: [], sdkPath: 'C:\\Program ' } }).pi.sdkPath).toBe('C:\\Program ');
  expect(normalizeSettings({ pi: { extraArgs: [], sdkPath: '' } }).pi).toEqual({ extraArgs: [] });
});

test('session titles and short labels distinguish Pi SDK chats from Pi CLI', () => {
  expect(sessionHarnessShort('pi')).toBe('Pi');
  expect(sessionHarnessShort('pi', 'cli')).toBe('Pi');
  expect(sessionHarnessShort('pi', 'sdk')).toBe('Pi SDK');
  expect(sessionTitleText({ title: 'Fix bug', config: { harness: 'pi', piRuntime: 'sdk', projectRoot: '/repo/app' } }))
    .toBe('Pi SDK app | Fix bug');
  expect(sessionTitleText({ title: 'Fix bug', config: { harness: 'pi', piRuntime: 'cli', projectRoot: '/repo/app' } }))
    .toBe('Pi app | Fix bug');
});
