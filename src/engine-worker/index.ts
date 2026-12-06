import { lstatSync } from 'node:fs';
import path from 'node:path';
import { createAdapter } from '../main/harness/registry';
import { piSdkStartupError, piSdkStatus } from '../main/pi/sdk-runtime';
import { runWorker } from './host';

const protocolWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);

// The runner supplies trusted resources, a disposable workspace and a credential-free profile.
// In particular, do not let the Pi child inherit the launching user's provider environment.
const inherited = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TMP', 'TEMP', 'TMPDIR']);
for (const key of Object.keys(process.env)) {
  if (!inherited.has(key.toUpperCase())) delete process.env[key];
}

process.exitCode = await runWorker(process.stdin, (line) => { protocolWrite(line); }, (ctx, start) => {
  const { profile, sdk } = start.harness;
  // Refuse an existing auth store without inspecting it. The runner provisions a fresh profile.
  if (lstatSync(path.join(profile, 'auth.json'), { throwIfNoEntry: false })) {
    throw new Error('Offline Pi requires a fresh profile without an auth store.');
  }
  Object.assign(process.env, {
    HOME: profile, USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile, XDG_CONFIG_HOME: profile,
    PI_CODING_AGENT_DIR: profile, PI_OFFLINE: '1', PI_TELEMETRY: '0',
  });
  return { adapter: createAdapter('pi', ctx), harnessVersion: piSdkStatus(ctx.runtime, sdk).version ?? null };
}, (error) => {
  const message = error instanceof Error ? error.message : '';
  // Pass through only host-owned or SDK allowlisted startup diagnostics, never provider text.
  const safe = piSdkStartupError(message).message;
  if (message === safe || message === 'Offline Pi requires a fresh profile without an auth store.') return message;
  if (message.startsWith('Incompatible Pi runtime:')) return 'Pi did not confirm the required Vocs Code extensions.';
  return 'Pi SDK adapter failed to start. Check the SDK, profile, resources and workspace paths.';
});
