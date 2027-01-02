import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { vi } from 'vitest';
import { computeLogin } from '../../src/main/bot-compute-login';
import type { HostCredentials } from '../../src/main/remote/relay-client';

const hash = (value: string) => createHash('sha256').update(value).digest('base64url');
const secret = () => randomBytes(32).toString('base64url');
const resource = 'https://code.vocs.io/v1/compute';
const client = 'vocs-code-compute';
const scope = 'compute:connect';
/** Local consent, single-use challenges and grant families. Never dispatch external fetches. */
export function fixtureLogin() {
  const original = fetch;
  const grants = new Map<string, { host: HostCredentials; verifier?: string; redirect?: string; access?: string; refresh?: string }>();
  const nonces = new Map<string, string>();
  const stats = { rotations: 0, lost: false, revoked: 0 };
  function validate(token: string, action: string, nonce: string, signature: string) {
    const grant = grants.get(token);
    if (!grant || nonces.get(nonce) !== token) throw Error('Bad challenge');
    nonces.delete(nonce);
    const message = ['vocs.compute.v1', client, scope, resource, grant.host.deviceId, action, hash(token), nonce].join('\n');
    const key = createPublicKey({ key: { ...grant.host.identity.sig.pub }, format: 'jwk' });
    if (!verify('sha256', Buffer.from(message), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))) throw Error('Invalid proof');
    return grant;
  }
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === '127.0.0.1') return original(input, init);
    if (url.origin !== 'https://auth.vocs.io' || init?.redirect !== 'error' || init.credentials !== 'omit' || init.method !== 'POST') throw Error('Unexpected network');
    const body = JSON.parse(String(init.body));
    const { token, grant_type, nonce, signature } = body;
    const grant = grants.get(token);
    if (body.client_id !== client || body.resource !== resource || body.scope !== scope || !grant) return new Response(null, { status: 403 });
    if (url.pathname === '/compute/revoke') {
      for (const [id, value] of grants) if (value === grant) grants.delete(id);
      stats.revoked++; return Response.json({ revoked: true });
    }
    if (url.pathname === '/compute/challenge') {
      const challenge = secret(); nonces.set(challenge, token); return Response.json({ nonce: challenge });
    }
    if (url.pathname !== '/compute/token') throw Error('Unknown endpoint');
    validate(token, grant_type, nonce, signature);
    if (grant_type === 'authorization_code') {
      if (hash(body.code_verifier) !== grant.verifier || grant.redirect !== body.redirect_uri) throw Error('Invalid PKCE');
      grants.delete(token);
    } else if (grant_type === 'refresh_token' && token === grant.refresh) stats.rotations++;
    else throw Error('Replay');
    if (grant.access) grants.delete(grant.access);
    grant.access = secret(); grant.refresh = secret();
    grants.set(grant.access, grant); grants.set(grant.refresh, grant);
    if (stats.lost) throw Error('Lost response');
    return Response.json({ scope, resource, access_token: grant.access, refresh_token: grant.refresh, expires_at: Date.now() + 300000 });
  });
  return { stats, restore: () => mock.mockRestore(),
    check(path: string, headers: Record<string, string>) {
      const token = headers['x-vocs-compute-access']!;
      const grant = validate(token, `GET\n${path}`, headers['x-vocs-compute-nonce']!, headers['x-vocs-compute-proof']!);
      if (token !== grant.access || grant.host.deviceId !== path.split('/')[3]) throw Error('Wrong enrollment');
    },
    async approve(host: HostCredentials, url: string) {
        const { origin, pathname, searchParams: p } = new URL(url);
        const redirect = p.get('redirect_uri')!;
        if (origin !== 'https://auth.vocs.io' || pathname !== '/compute/authorize' || p.get('device') !== host.deviceId || p.get('code_challenge_method') !== 'S256' ||
            !/^http:\/\/127\.0\.0\.1:\d+\/oauth\/compute$/.test(redirect)) throw Error('Invalid authorization');
        const code = secret(); grants.set(code, { host, verifier: p.get('code_challenge')!, redirect });
        const result = await original(`${redirect}?code=${code}&state=${p.get('state')}`);
        if (!result.ok) throw Error('Callback failed');
    },
    async desktop(host: HostCredentials, disconnect = () => {}) {
      let value: string | undefined;
      const store = { secureStorageAvailable: true, async get() { return value; }, async set(_: string, next: string) { value = next; }, async clear() { value = undefined; } };
      const reopen = () => computeLogin(store, () => host, disconnect);
      const login = reopen();
      await login.consent(url => this.approve(host, url));
      return { login, reopen, store };
    },
  };
}
