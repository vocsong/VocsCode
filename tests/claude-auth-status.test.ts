import { ChildProcess } from 'node:child_process';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { readClaudeAuthStatus } from '../src/main/harness/claude-auth-status';
import { spawnTool } from '../src/main/harness/spawn';
import { MAX_CAPTURE_BYTES, RuntimeResolver, clearRuntimeProbeCache } from '../src/main/runtime';
import { defaultSettings } from '../src/main/settings';

vi.mock('../src/main/harness/spawn', () => ({ spawnTool: vi.fn(), killTree: vi.fn() }));

function child(code: number, stdout: string, hangs = false) {
  const result = Object.assign(new ChildProcess(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  if (!hangs) queueMicrotask(() => {
    result.stdout.end(stdout);
    result.stderr.end();
    result.emit('close', code);
  });
  return result;
}

const subscription = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'fixture@example.invalid', accountId: 'fixture-account-id' });
const dir = path.resolve('fixture-runtime');
const binary = path.join(dir, 'fixture-claude');

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  clearRuntimeProbeCache();
});

it.each([
  { label: 'logged out even with nonzero status', code: 1, stdout: '{"loggedIn":false}', authenticated: false },
  { label: 'Claude subscription without identity', code: 0, stdout: subscription, authenticated: true, authMethod: 'subscription' },
  { label: 'API key', code: 0, stdout: '{"loggedIn":true,"authMethod":"api_key"}', authenticated: true, authMethod: 'api-key' },
  { label: 'console', code: 0, stdout: '{"loggedIn":true,"authMethod":"console"}', authenticated: true, authMethod: 'api-key' },
  { label: 'other method', code: 0, stdout: '{"loggedIn":true,"authMethod":"other"}', authenticated: true, authMethod: 'other' },
  { label: 'no reported method', code: 0, stdout: '{"loggedIn":true}', authenticated: true, authMethod: 'other' },
  { label: 'logged in but nonzero status', code: 1, stdout: subscription, authenticated: 'unknown' },
  { label: 'timeout', code: 0, stdout: '', hangs: true, authenticated: 'unknown' },
  { label: 'truncated JSON with a complete prefix', code: 0, stdout: subscription.padEnd(MAX_CAPTURE_BYTES + 1), authenticated: 'unknown' },
  { label: 'unparseable output', code: 0, stdout: 'fixture garbage', authenticated: 'unknown' },
  { label: 'older CLI without auth status', code: 2, stdout: 'unknown command: auth', authenticated: 'unknown' },
])('Claude availability: $label', async ({ code, stdout, hangs, authenticated, authMethod }) => {
  if (hangs) vi.useFakeTimers();
  const settings = { ...defaultSettings(), binaries: { claude: binary } };
  const runtime = new RuntimeResolver({ appRuntimeDir: dir, resourcesDir: dir, appRoot: dir }, () => settings);
  vi.spyOn(runtime, 'resolve').mockReturnValue({ path: binary, source: 'settings' });
  vi.mocked(spawnTool).mockImplementationOnce(() => child(0, '2.1.322\n')).mockImplementationOnce(() => child(code, stdout, hangs));

  const pending = runtime.availability('claude');
  if (hangs) await vi.runAllTimersAsync();
  expect(await pending).toStrictEqual({
    available: true, version: '2.1.322', binaryPath: binary, source: 'settings',
    detail: authenticated === 'unknown'
      ? 'Runtime installed; sign-in could not be verified. Sign in or update the runtime, then check again.'
      : 'settings runtime',
    authenticated, authMethod,
  });
  expect(vi.mocked(spawnTool).mock.calls.map(([file, args]) => [file, args])).toEqual([
    [binary, ['--version']], [binary, ['auth', 'status', '--json']],
  ]);
});

it('the shared parser returns auth facts only, even when the CLI includes identity', () => {
  expect(readClaudeAuthStatus({ code: 0, stdout: subscription })).toStrictEqual({
    authenticated: true, authMethod: 'subscription',
  });
});
