import { createHash, createPrivateKey, randomBytes, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { deferred } from './util/async';
import { computeAccountHint, computeRouteAccount } from '../shared/compute-host-id';
import type { HostCredentials } from './remote/relay-client';

const client = { client_id: 'vocs-code-compute', scope: 'compute:connect', resource: 'https://code.vocs.io/v1/compute' };
const login = 'https://auth.vocs.io/compute/';
const opaque = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{43}$/.test(value);
const random = () => randomBytes(32).toString('base64url');
const hash = (text: string) => createHash('sha256').update(text).digest('base64url');
const denied = () => Error('Compute authorization unavailable. Consent again on this computer.');
export const grantKey = 'compute-login-v1';
interface ProtectedStore {
  readonly secureStorageAvailable: boolean;
  get(id: string): Promise<string | undefined>;
  set(id: string, value: string): Promise<void>;
  clear(id: string): Promise<void>;
}
interface Saved { device: string; thumbprint: string; refresh: string; rotating?: boolean }
async function post(path: 'challenge' | 'token' | 'revoke', token: string, extra = {}) {
  const response = await fetch(login + path, { method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(8000),
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...client, token, ...extra }) });
  if (!response.ok || response.redirected) throw denied();
  return await response.json() as Record<string, unknown>;
}
function enrollment(creds: HostCredentials | null) {
  if (!creds?.deviceId || !creds.deviceToken || !/^https:\/\/code\.vocs\.io\/?$/.test(creds.relayUrl) || !computeAccountHint(creds.deviceId)) throw denied();
  const { x, y, kty, crv } = creds.identity.sig.pub;
  if (!opaque(x) || !opaque(y) || crv !== 'P-256' || kty !== 'EC') throw denied();
  const thumbprint = hash(JSON.stringify({ crv, kty, x, y }));
  return { device: creds.deviceId, thumbprint, privateKey: creds.identity.sig.priv };
}
type Host = ReturnType<typeof enrollment>;
async function proof(host: Host, token: string, action: string) {
  const { nonce } = await post('challenge', token);
  if (!opaque(nonce)) throw denied();
  const message = ['vocs.compute.v1', client.client_id, client.scope, client.resource, host.device, action, hash(token), nonce].join('\n');
  const key = createPrivateKey({ key: { ...host.privateKey }, format: 'jwk' });
  const signature = sign('sha256', Buffer.from(message), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return { nonce, signature };
}
async function authorize(device: string, open: (url: string) => Promise<void>, signal: AbortSignal) {
  const state = random();
  const code_verifier = random();
  const result = deferred<string>();
  let redirect_uri = '';
  const server = createServer((req, res) => {
    const url = new URL(redirect_uri);
    const params = new URLSearchParams(req.url?.split('?')[1]);
    const code = params.get('code');
    const valid = req.method === 'GET' && req.headers.host === url.host && req.url === `${url.pathname}?${params}` &&
      params.size === 2 && params.get('state') === state && opaque(code);
    res.writeHead(valid ? 200 : 400, { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' });
    res.end(valid ? 'Return to Vocs Code.' : 'Invalid callback.');
    if (valid) result.resolve(code);
  });
  const cancel = () => result.reject(denied());
  signal.addEventListener('abort', cancel, { once: true });
  const timeout = setTimeout(cancel, 300000);
  try {
    server.on('error', cancel);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string' || signal.aborted) return cancel();
      redirect_uri = `http://127.0.0.1:${address.port}/oauth/compute`;
      const query = new URLSearchParams({ ...client, device, state, response_type: 'code', redirect_uri, code_challenge_method: 'S256', code_challenge: hash(code_verifier) });
      void open(`${login}authorize?${query}`).catch(cancel);
    });
    return { code: await result.promise, code_verifier, redirect_uri };
  } finally {
    clearTimeout(timeout); signal.removeEventListener('abort', cancel); server.close(); server.closeAllConnections();
  }
}

/** One owner per profile. The protected rotating marker prevents replay after a crash
 * between consuming the single-use refresh credential and replacing it on disk. */
export function computeLogin(store: ProtectedStore, credentials: () => HostCredentials | null, disconnect: () => void, failed: () => void = disconnect) {
  let access: { token: string; expires: number; device: string; thumbprint: string } | undefined;
  let lifetime = new AbortController();
  let tail = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function serial<T>(fn: () => Promise<T>) {
    const result = tail.then(fn);
    tail = result.then(() => {}, () => {});
    return result;
  }
  function stop() {
    lifetime.abort(); clearTimeout(timer); access = undefined; disconnect();
  }
  async function erase() {
    const raw = await store.get(grantKey);
    await store.clear(grantKey);
    if (!raw) return;
    const saved = JSON.parse(raw) as Saved;
    if (opaque(saved.refresh)) await post('revoke', saved.refresh);
  }
  function check(signal: AbortSignal, host: Host) {
    const current = enrollment(credentials());
    if (!store.secureStorageAvailable || signal.aborted || current.device !== host.device || current.thumbprint !== host.thumbprint) throw denied();
  }
  async function exchange(signal: AbortSignal, host: Host, token: string, grant_type: 'authorization_code' | 'refresh_token', extra = {}) {
    check(signal, host);
    const signed = await proof(host, token, grant_type);
    check(signal, host);
    const data = await post('token', token, { grant_type, ...signed, ...extra });
    const { access_token, refresh_token, expires_at } = data;
    if (!opaque(refresh_token) || !opaque(access_token) || data.scope !== client.scope || data.resource !== client.resource ||
        typeof expires_at !== 'number' || !Number.isSafeInteger(expires_at) || expires_at <= Date.now() + 5000 || expires_at > Date.now() + 300000) throw denied();
    const { device, thumbprint } = host;
    try {
      check(signal, host);
      await store.set(grantKey, JSON.stringify({ device, thumbprint, refresh: refresh_token }));
      check(signal, host);
    } catch { await post('revoke', refresh_token).catch(failed); throw denied(); }
    access = { device, thumbprint, token: access_token, expires: expires_at };
    clearTimeout(timer);
    timer = setTimeout(() => { void run().catch(failed); }, Math.max(1000, expires_at - Date.now() - 30000));
    timer.unref();
  }
  function run(path?: string, open?: (url: string) => Promise<void>) {
    const signal = lifetime.signal;
    return serial(async () => {
      if (signal.aborted) throw denied();
      try {
        const host = enrollment(credentials());
        check(signal, host);
        if (open) {
          await erase();
          check(signal, host);
          const { code, ...extra } = await authorize(host.device, open, signal);
          await exchange(signal, host, code, 'authorization_code', extra);
        } else if (!access || access.expires <= Date.now() + 31000) {
          const saved = JSON.parse(await store.get(grantKey) ?? 'null') as Saved | null;
          if (!saved || saved.rotating || saved.device !== host.device || saved.thumbprint !== host.thumbprint || !opaque(saved.refresh)) throw denied();
          await store.set(grantKey, JSON.stringify({ ...saved, rotating: true }));
          await exchange(signal, host, saved.refresh, 'refresh_token');
        }
        check(signal, host);
        if (!access || host.device !== access.device || host.thumbprint !== access.thumbprint) throw denied();
        if (!path) return;
        const prefix = `/v1/compute/${host.device}/`;
        if (!path.startsWith(prefix) || !computeRouteAccount(host.device, path.slice(prefix.length))) throw denied();
        const token = access.token;
        const { nonce, signature } = await proof(host, token, `GET\n${path}`);
        check(signal, host);
        if (access.expires <= Date.now() + 2000) throw denied();
        return { 'x-vocs-compute-access': token, 'x-vocs-compute-nonce': nonce, 'x-vocs-compute-proof': signature };
      } catch {
        if (!signal.aborted) { stop(); await erase().catch(failed); }
        throw denied();
      }
    });
  }
  return {
    thumbprint: () => enrollment(credentials()).thumbprint,
    resume: () => run(),
    consent(open: (url: string) => Promise<void>) { stop(); lifetime = new AbortController(); return run(undefined, open); },
    async headers(path: string) { const headers = await run(path); if (!headers) throw denied(); return headers; },
    close: stop,
    revoke() { stop(); return serial(erase); },
  };
}
export type ComputeLogin = ReturnType<typeof computeLogin>;
