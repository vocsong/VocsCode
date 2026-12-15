import { lstatSync } from 'node:fs';
import path from 'node:path';
import { piSdkStartupError } from '../main/pi/sdk-runtime';

const inherited = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TMP', 'TEMP', 'TMPDIR']);
const AUTH_STORE_REFUSED = 'Offline Pi requires a fresh profile without an auth store.';

export function scrubWorkerEnvironment(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (!inherited.has(key.toUpperCase())) delete env[key];
  }
}

/** The runner supplies trusted resources, a disposable workspace and a credential-free profile. */
export function prepareOfflineProfile(env: NodeJS.ProcessEnv, profile: string): void {
  // Refuse an existing auth store without inspecting it. The runner provisions a fresh profile.
  if (lstatSync(path.join(profile, 'auth.json'), { throwIfNoEntry: false })) throw new Error(AUTH_STORE_REFUSED);
  Object.assign(env, {
    HOME: profile, USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile, XDG_CONFIG_HOME: profile,
    PI_CODING_AGENT_DIR: profile, PI_OFFLINE: '1', PI_TELEMETRY: '0',
  });
}

export function safeStartupMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  // Only exact, host-owned or SDK-allowlisted messages may cross the wire.
  if (message === piSdkStartupError(message).message || message === AUTH_STORE_REFUSED) return message;
  if (message.startsWith('Incompatible Pi runtime:')) return 'Pi did not confirm the required Vocs Code extensions.';
  return 'Pi SDK adapter failed to start. Check the SDK, profile, resources and workspace paths.';
}
