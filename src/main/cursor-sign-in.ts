/** Desktop-only Cursor SDK account setup. Nothing from the vendor response crosses IPC. */
import type { HarnessLoginResult } from '../shared/harness-setup';

// Pinned to @cursor/sdk 1.0.40's production defaults; a different backend cannot use this login.
const BACKEND = 'https://api2.cursor.sh';
const WEBSITE = 'https://cursor.com';
const LOGIN_TIMEOUT_MS = 5 * 60_000;
export const CURSOR_SDK_REPAIR = 'The bundled Cursor SDK is missing or could not load. Repair or reinstall Vocs Code; installing Cursor CLI will not fix this.';
const FAILED = { ok: false, error: 'Cursor sign-in did not complete. Check your browser and connection, then retry.' } as const;

function configuredBackend(): string {
  return (process.env.CURSOR_BACKEND_URL ?? BACKEND).replace(/\/+$/, '');
}

export async function loadCursorAuth() {
  try {
    const { Cursor, FileCredentialStore } = await import('@cursor/sdk');
    if (typeof Cursor.auth?.login === 'function' && typeof Cursor.auth.status === 'function' && typeof FileCredentialStore === 'function') {
      return { auth: Cursor.auth, FileCredentialStore };
    }
  } catch {
    return null;
  }
  return null;
}

/** The SDK's local status verifies file shape and expiry, not account entitlement. */
export async function cursorAccountDetected(auth: NonNullable<Awaited<ReturnType<typeof loadCursorAuth>>>['auth']): Promise<boolean | 'unknown'> {
  try {
    const stored = await auth.status();
    // Match the SDK's existing runtime credential lookup (the stored key is backend-paired).
    return stored.status === 'logged-in' && stored.backendUrl === configuredBackend();
  } catch {
    return 'unknown';
  }
}

function cursorBrowserUrl(raw: string): string {
  const url = new URL(raw);
  if (url.origin !== WEBSITE || url.pathname !== '/loginDeepControl' || url.username || url.password || url.hash || url.searchParams.size !== 4 ||
      !url.searchParams.get('challenge') || !url.searchParams.get('uuid') || url.searchParams.get('mode') !== 'login' || url.searchParams.get('redirectTarget') !== 'sdk') {
    throw new Error('Invalid Cursor sign-in URL.');
  }
  return url.href;
}

export function createCursorSignIn(openExternal: (url: string) => Promise<void>, onCompleted: () => Promise<void>) {
  // Hold the in-flight slot until the SDK settles, even after the renderer's deadline. In this
  // SDK version the abort signal stops polling, not the RPCs that mint the key and read identity.
  let running: Promise<HarnessLoginResult> | undefined;
  return (): Promise<HarnessLoginResult> => {
    if (running) return running;
    if (configuredBackend() !== BACKEND) {
      return Promise.resolve({ ok: false, error: 'Cursor browser sign-in requires the default Cursor backend. Remove the CURSOR_BACKEND_URL override and restart Vocs Code, or use a configured Cursor API key.' });
    }
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<typeof FAILED>((resolve) => {
      timer = setTimeout(() => { abort.abort(); resolve(FAILED); }, LOGIN_TIMEOUT_MS);
    });
    const work = (async (): Promise<HarnessLoginResult> => {
      try {
        const sdk = await loadCursorAuth();
        abort.signal.throwIfAborted();
        if (!sdk) return { ok: false, error: CURSOR_SDK_REPAIR };
        const { auth, FileCredentialStore } = sdk;
        // Keep the SDK's default path, format, permissions and cache invalidation. Guard the
        // write against a late RPC result; once the local commit begins, let it finish.
        const store = new class extends FileCredentialStore {
          override async save(credentials: Parameters<InstanceType<typeof FileCredentialStore>['save']>[0]) {
            abort.signal.throwIfAborted();
            clearTimeout(timer);
            await super.save(credentials);
          }
        }();
        await auth.login({
          backendUrl: BACKEND, websiteUrl: WEBSITE, signal: abort.signal, store,
          openBrowser: async (url) => {
            abort.signal.throwIfAborted();
            await openExternal(cursorBrowserUrl(url));
          }
        });
        abort.signal.throwIfAborted();
        await onCompleted();
        return { ok: true, kind: 'completed' };
      } catch {
        return FAILED;
      }
    })();
    running = Promise.race([work, deadline]);
    void work.finally(() => { clearTimeout(timer); running = undefined; });
    return running;
  };
}
