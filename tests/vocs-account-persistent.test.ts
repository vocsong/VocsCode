/** "Keep me signed in": device enrollment, vault, restore, rotation and sign-out against a fake
 *  issuer that follows the identity-service contract. Uses the real MCP SDK and loopback callback. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createVocsAccount, VOCS_REALMS, vocsAccountVaultId, vocsDeviceName, type VocsAccountVault } from '../src/main/vocs-account';
import { createNativeMcpOAuth } from '../src/main/mcp/oauth';
import type { VocsAccountRealm, VocsAccountState } from '../src/shared/vocs-account';

const YEAR = 365 * 24 * 60 * 60 * 1000;
const ENDED = 'Your sign-in ended. Sign in again.';
const brokers: ReturnType<typeof createVocsAccount>[] = [];
/** What `get` returned when the page was last told of a change: whatever a test did, that is the final state. */
const told = new Map<(typeof brokers)[number], string>();
afterEach(async () => {
  vi.useRealTimers();
  for (const broker of brokers.splice(0)) {
    const last = JSON.stringify(broker.get());
    if (told.has(broker)) expect(told.get(broker)).toBe(last);
    await broker.dispose();
  }
});
function deferred<T>() { let resolve!: (v: T) => void; const promise = new Promise<T>(r => resolve = r); return { promise, resolve }; }
const token = (n: number | string) => `rt${String(n).padStart(41, '0')}`; // 43 base64url chars, like the issuer's
const catalogBody = (realm: VocsAccountRealm, id = 'a'.repeat(64)) => {
  const T = VOCS_REALMS[realm];
  return {
    version: 1, account: { id, identityIssuer: T.identityIssuer },
    connections: [{ id: 'openrouter', name: 'OpenRouter', transport: 'streamable-http', resource: T.hub + '/openrouter', authorizationServer: T.hub, accountScopes: ['models:read'], authorization: 'oauth_required', executionReadiness: 'not_checked' }],
    policy: { authorizationRequiredPerResource: true, localServersSynced: false, offlineCloudAccess: false }
  };
};
function netError(code: string) { return Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) }); }

/** In-memory stand-in for SecretStore with an ordered event log. `data` is what is on disk; with
 *  `memoryOnly` (no OS keychain) values go to `memory`, as SecretStore's session-only ids do. */
function memoryVault(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const memory = new Map<string, string>();
  const events: string[] = [];
  const vault = {
    data, memory, events, memoryOnly: false, failSet: false,
    get: vi.fn(async (id: string) => memory.get(id) ?? data.get(id)),
    set: vi.fn(async (id: string, value: string) => {
      if (vault.failSet) { events.push(`vault:set-failed:${id}`); throw new Error('disk full'); }
      events.push(`vault:set:${id}:${(JSON.parse(value) as { refreshToken: string }).refreshToken}`);
      if (vault.memoryOnly) { memory.set(id, value); data.delete(id); } else data.set(id, value);
    }),
    clear: vi.fn(async (id: string) => { events.push(`vault:clear:${id}`); data.delete(id); memory.delete(id); }),
    isMemoryOnly: () => vault.memoryOnly
  };
  return vault;
}
type Vault = ReturnType<typeof memoryVault>;

/** A fake identity service + Hub following persistent-login-spec.md. */
function issuer(realm: VocsAccountRealm = 'staging', vault: Vault = memoryVault()) {
  const T = VOCS_REALMS[realm];
  let browserUrl: URL | undefined;
  let serial = 0;
  let deviceSerial = 0;
  const events = vault.events;
  const live = new Map<string, { deviceId: string; expiresAt: number }>(); // refresh token -> grant
  const revoked: string[] = [];
  const access = new Set<string>();
  const catalogAccount = { id: 'a'.repeat(64) };
  const enrollment = vi.fn(async (_params: URLSearchParams): Promise<Response> => {
    const deviceId = `dev-${++deviceSerial}`, refresh = token(`e${deviceSerial}`), at = `at-${++serial}`;
    // One clock read: a second one can land a millisecond later and give the grant two expiries.
    const expiresAt = Date.now() + YEAR;
    live.set(refresh, { deviceId, expiresAt }); access.add(at);
    return Response.json({ access_token: at, token_type: 'Bearer', expires_in: 300, scope: 'catalog:read', refresh_token: refresh, device_id: deviceId, device_expires_at: expiresAt });
  });
  const refresh = vi.fn(async (params: URLSearchParams): Promise<Response> => {
    const grant = live.get(params.get('refresh_token')!);
    if (!grant) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    live.delete(params.get('refresh_token')!);
    const next = token(++serial), at = `at-${serial}`;
    live.set(next, grant); access.add(at);
    return Response.json({ access_token: at, token_type: 'Bearer', expires_in: 300, scope: 'catalog:read', refresh_token: next, device_id: grant.deviceId, device_expires_at: grant.expiresAt });
  });
  const revoke = vi.fn(async (params: URLSearchParams): Promise<Response> => {
    const value = params.get('token')!; revoked.push(value); live.delete(value);
    return new Response(null, { status: 200 });
  });
  const catalog = vi.fn(async (): Promise<Response> => Response.json(catalogBody(realm, catalogAccount.id)));
  const temporaryExchange = vi.fn(async (): Promise<Response> => { const at = `at-${++serial}`; access.add(at); return Response.json({ access_token: at, token_type: 'Bearer', expires_in: 300, scope: 'catalog:read' }); });
  const urls: string[] = [];
  const network = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input); urls.push(url);
    expect(init?.redirect).toBe('manual');
    const headers = new Headers(init?.headers);
    if (url === T.resource) {
      const bearer = headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
      events.push(`catalog:${bearer}`);
      if (!access.has(bearer)) return new Response(null, { status: 401 });
      return catalog();
    }
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('cookie')).toBe(false);
    expect(headers.has('origin')).toBe(false);
    if (url.includes('.well-known/oauth-protected-resource')) return Response.json({ resource: T.resource, authorization_servers: [T.issuer], scopes_supported: ['catalog:read'] });
    if (url.includes('.well-known/')) return Response.json({
      issuer: T.issuer, authorization_endpoint: T.issuer + '/oauth2/authorize', token_endpoint: T.issuer + '/oauth2/token',
      response_types_supported: ['code'], grant_types_supported: ['authorization_code'], token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256']
    });
    const params = new URLSearchParams(String(init?.body));
    expect(params.has('client_secret')).toBe(false);
    if (url === T.issuer + '/oauth2/revoke') { events.push(`revoke:${params.get('token')}`); return revoke(params); }
    if (url === T.issuer + '/oauth2/token') {
      expect(params.get('resource')).toBe(T.resource);
      if (params.get('grant_type') === 'refresh_token') {
        expect(params.get('client_id')).toBe('vocs-code-device');
        events.push(`refresh:${params.get('refresh_token')}`);
        return refresh(params);
      }
      expect(params.get('grant_type')).toBe('authorization_code');
      expect(new URL(params.get('redirect_uri')!).pathname).toBe('/oauth/vocs');
      expect(createHash('sha256').update(params.get('code_verifier')!).digest('base64url')).toBe(browserUrl!.searchParams.get('code_challenge'));
      if (params.get('client_id') === 'vocs-code') { expect(params.has('device_name')).toBe(false); return temporaryExchange(); }
      expect(params.get('client_id')).toBe('vocs-code-device');
      return enrollment(params);
    }
    throw new Error(`Unexpected endpoint ${url}`);
  });
  const browser = vi.fn(async (url: string) => {
    browserUrl = new URL(url);
    expect(browserUrl.searchParams.get('resource')).toBe(T.resource);
    const callback = new URL(browserUrl.searchParams.get('redirect_uri')!);
    callback.searchParams.set('code', 'synthetic-code'); callback.searchParams.set('state', browserUrl.searchParams.get('state')!);
    await fetch(callback);
  });
  const lastBrowserUrl = () => browserUrl;
  return { T, vault, events, network, browser, enrollment, refresh, revoke, catalog, temporaryExchange, live, revoked, urls, catalogAccount, lastBrowserUrl };
}
type Issuer = ReturnType<typeof issuer>;
function broker(f: Issuer, extra: Partial<Parameters<typeof createVocsAccount>[0]> = {}) {
  const b = createVocsAccount({ realm: f.T === VOCS_REALMS.production ? 'production' : 'staging', fetch: f.network as typeof fetch, openExternal: f.browser, timeoutMs: 2000, vault: f.vault as VocsAccountVault, platform: 'win32', changed: () => { told.set(b, JSON.stringify(b.get())); }, ...extra });
  brokers.push(b);
  told.set(b, JSON.stringify(b.get()));
  return b;
}
const stored = (f: Issuer, realm: VocsAccountRealm = 'staging') => {
  const raw = f.vault.data.get(vocsAccountVaultId(realm));
  return raw === undefined ? undefined : JSON.parse(raw) as Record<string, unknown>;
};
/** A valid vault record for an issuer-side grant that the fake issuer knows. */
function seed(f: Issuer, realm: VocsAccountRealm = 'staging', patch: Record<string, unknown> = {}) {
  const T = VOCS_REALMS[realm];
  const refresh = token('seed'), deviceId = 'dev-seed', deviceExpiresAt = Date.now() + YEAR - 1000;
  f.live.set(refresh, { deviceId, expiresAt: deviceExpiresAt });
  const record = { v: 1, issuer: T.issuer, clientId: 'vocs-code-device', resource: T.resource, deviceId, refreshToken: refresh, deviceExpiresAt, ...patch };
  f.vault.data.set(vocsAccountVaultId(realm), JSON.stringify(record));
  return record;
}
/** Every string a renderer or log could have seen must be free of token material. */
function expectNoSecrets(values: unknown[], f: Issuer) {
  const text = JSON.stringify(values);
  expect(text).not.toMatch(/rt0{2,}|at-\d|refresh_token|access_token|refreshToken/);
  for (const secret of [...f.live.keys(), ...f.revoked]) expect(text).not.toContain(secret);
}

describe('device enrollment ("Keep me signed in")', () => {
  it('enrolls the device client with the platform label and keeps the exact vault record', async () => {
    const f = issuer(); const b = broker(f);
    const state = await b.signIn({ persist: true });
    expect(state).toMatchObject({ status: 'signed_in', persistent: true, accountId: 'a'.repeat(64), keychain: true });
    expect(state.deviceExpiresAt).toBeGreaterThan(Date.now() + YEAR - 60_000);
    expect(state.expiresAt).toBeUndefined();
    expect(f.lastBrowserUrl()!.searchParams.get('client_id')).toBe('vocs-code-device');
    expect(f.enrollment.mock.calls[0]![0].get('device_name')).toBe('Vocs Code on Windows');
    const record = stored(f)!;
    expect(Object.keys(record).sort()).toEqual(['clientId', 'deviceExpiresAt', 'deviceId', 'issuer', 'refreshToken', 'resource', 'v']);
    expect(record).toMatchObject({ v: 1, issuer: f.T.issuer, clientId: 'vocs-code-device', resource: f.T.resource, deviceId: 'dev-1', refreshToken: token('e1'), deviceExpiresAt: state.deviceExpiresAt });
    expectNoSecrets([state, b.get()], f);
  });

  it('labels the device by platform only', () => {
    expect(vocsDeviceName('win32')).toBe('Vocs Code on Windows');
    expect(vocsDeviceName('darwin')).toBe('Vocs Code on macOS');
    expect(vocsDeviceName('linux')).toBe('Vocs Code on Linux');
  });

  it('writes the refresh token to the vault before the access token is first used', async () => {
    const f = issuer(); const b = broker(f);
    await b.signIn({ persist: true });
    const write = f.events.findIndex(e => e.startsWith('vault:set:'));
    const use = f.events.findIndex(e => e.startsWith('catalog:'));
    expect(write).toBeGreaterThanOrEqual(0); expect(use).toBeGreaterThan(write);
  });

  it('persist=false keeps the existing vocs-code flow and never writes the vault', async () => {
    const f = issuer(); const b = broker(f);
    const state = await b.signIn({ persist: false });
    expect(state).toMatchObject({ status: 'signed_in' }); expect(state.persistent).toBeUndefined();
    expect(state.expiresAt).toBeGreaterThan(Date.now());
    expect(f.lastBrowserUrl()!.searchParams.get('client_id')).toBe('vocs-code');
    expect(f.enrollment).not.toHaveBeenCalled(); expect(f.temporaryExchange).toHaveBeenCalledTimes(1);
    expect(f.vault.set).not.toHaveBeenCalled();
    await b.signOut(); expect(f.vault.set).not.toHaveBeenCalled();
    expect(await broker(f).signIn()).toMatchObject({ status: 'signed_in' }); // no argument = temporary
    expect(f.vault.set).not.toHaveBeenCalled();
  });

  it('a temporary sign-in replaces a kept one: the record is cleared and its device revoked', async () => {
    const f = issuer(); const record = seed(f);
    const state = await broker(f).signIn({ persist: false });
    expect(state.status).toBe('signed_in');
    await vi.waitFor(() => expect(f.revoked).toContain(record.refreshToken));
    expect(stored(f)).toBeUndefined(); expect(f.vault.set).not.toHaveBeenCalled();
  });

  it('production offers kept sign-in: enrolls vocs-code-device, keeps the 1-year record and restores across restarts', async () => {
    const f = issuer('production'); const b = broker(f);
    expect(b.get()).toMatchObject({ realm: 'production', deviceSignIn: true });
    expect(VOCS_REALMS.production.deviceClientId).toBe('vocs-code-device');
    const state = await b.signIn({ persist: true });
    expect(state).toMatchObject({ status: 'signed_in', realm: 'production', persistent: true, accountId: 'a'.repeat(64), keychain: true });
    expect(state.deviceExpiresAt).toBeGreaterThan(Date.now() + YEAR - 60_000);
    expect(state.expiresAt).toBeUndefined();
    expect(f.lastBrowserUrl()!.searchParams.get('client_id')).toBe('vocs-code-device');
    expect(f.enrollment).toHaveBeenCalledTimes(1);
    expect(stored(f, 'production')).toMatchObject({ v: 1, issuer: VOCS_REALMS.production.issuer, clientId: 'vocs-code-device', resource: VOCS_REALMS.production.resource, deviceId: 'dev-1', refreshToken: token('e1'), deviceExpiresAt: state.deviceExpiresAt });
    expect(f.urls.every(url => !url.includes('staging'))).toBe(true);
    expectNoSecrets([state, b.get()], f);
    // Restarting restores from the production vault slot.
    await b.dispose();
    const restored = await broker(f).restore();
    expect(restored).toMatchObject({ status: 'signed_in', realm: 'production', persistent: true, deviceExpiresAt: state.deviceExpiresAt });
    expect(broker(issuer('staging')).get().deviceSignIn).toBe(true);
  });

  it('production still supports temporary sign-in when persist=false', async () => {
    const f = issuer('production'); const b = broker(f);
    const state = await b.signIn({ persist: false });
    expect(state).toMatchObject({ status: 'signed_in', realm: 'production' }); expect(state.persistent).toBeUndefined();
    expect(state.expiresAt).toBeGreaterThan(Date.now());
    expect(f.lastBrowserUrl()!.searchParams.get('client_id')).toBe('vocs-code');
    expect(f.enrollment).not.toHaveBeenCalled(); expect(f.temporaryExchange).toHaveBeenCalledTimes(1);
    expect(f.vault.set).not.toHaveBeenCalled();
  });

  it('falls back to a clear message when the issuer does not offer the device client yet', async () => {
    const f = issuer(); f.enrollment.mockImplementation(async () => Response.json({ error: 'invalid_client', error_description: 'PRIVATE_DETAIL' }, { status: 401 }));
    const state = await broker(f).signIn({ persist: true });
    expect(state).toMatchObject({ status: 'signed_out', realm: 'staging' });
    expect(state.error).toMatch(/not available for this Vocs account yet.*Keep me signed in on this computer/);
    expect(state.error).not.toContain('PRIVATE_DETAIL'); expect(f.vault.set).not.toHaveBeenCalled(); expect(f.catalog).not.toHaveBeenCalled();
  });

  it('says so when the authorization redirect refuses the device client', async () => {
    const f = issuer();
    f.browser.mockImplementation(async (url: string) => {
      const browserUrl = new URL(url); const callback = new URL(browserUrl.searchParams.get('redirect_uri')!);
      callback.searchParams.set('error', 'unauthorized_client'); callback.searchParams.set('state', browserUrl.searchParams.get('state')!);
      await fetch(callback);
    });
    const state = await broker(f).signIn({ persist: true });
    expect(state.status).toBe('signed_out'); expect(state.error).toMatch(/not available for this Vocs account yet/);
  });

  it('asks for a fresh browser sign-in when enrollment needs one, and never re-sends the consumed code', async () => {
    // Like the issuer: the first exchange consumes the code; a second one gets a plain invalid_grant.
    const f = issuer();
    f.enrollment
      .mockImplementationOnce(async () => Response.json({ error: 'invalid_grant', error_description: 'fresh_sign_in_required' }, { status: 400 }))
      .mockImplementation(async () => Response.json({ error: 'invalid_grant' }, { status: 400 }));
    const state = await broker(f).signIn({ persist: true });
    expect(state.status).toBe('signed_out'); expect(state.error).toMatch(/fresh sign-in/); expect(f.vault.set).not.toHaveBeenCalled();
    expect(f.enrollment).toHaveBeenCalledTimes(1);
  });

  it('cancel while the device exchange is answering revokes the grant it returns', async () => {
    const f = issuer(); const gate = deferred<void>(); const sent = deferred<void>();
    const original = f.enrollment.getMockImplementation()!;
    f.enrollment.mockImplementation(async (params) => { const answer = await original(params); sent.resolve(); await gate.promise; return answer; });
    const b = broker(f); const pending = b.signIn({ persist: true });
    await sent.promise;
    b.cancel(); gate.resolve();
    expect((await pending).status).toBe('signed_out');
    await vi.waitFor(() => expect(f.revoked).toEqual([token('e1')]));
    expect(f.live.size).toBe(0); expect(f.vault.set).not.toHaveBeenCalled(); expect(f.catalog).not.toHaveBeenCalled();
  });

  it('a failed catalog after enrollment ends the new device instead of leaving it behind', async () => {
    const f = issuer(); f.catalog.mockResolvedValue(new Response(null, { status: 403 }));
    const state = await broker(f).signIn({ persist: true });
    expect(state.status).toBe('signed_out'); expect(state.error).toMatch(/staging administrator/);
    await vi.waitFor(() => expect(f.revoked).toContain(token('e1')));
    await vi.waitFor(() => expect(stored(f)).toBeUndefined());
  });

  it('cancel after enrollment revokes the device and forgets its record', async () => {
    const f = issuer(); const held = deferred<Response>(); f.catalog.mockImplementationOnce(() => held.promise);
    const b = broker(f); const pending = b.signIn({ persist: true });
    await vi.waitFor(() => expect(f.catalog).toHaveBeenCalledTimes(1));
    b.cancel(); held.resolve(Response.json(catalogBody('staging')));
    expect((await pending).status).toBe('signed_out');
    await vi.waitFor(() => expect(f.revoked).toContain(token('e1')));
    await vi.waitFor(() => expect(stored(f)).toBeUndefined());
  });

  it('vault write failure keeps the sign-in in memory for this run and tells the user', async () => {
    const f = issuer(); f.vault.failSet = true; const b = broker(f);
    const state = await b.signIn({ persist: true });
    expect(state).toMatchObject({ status: 'signed_in', persistent: true });
    expect(state.notice).toMatch(/could not save your sign-in on this computer/);
    expect(stored(f)).toBeUndefined();
    // The in-memory token rotates normally (the fake issuer rejects a stale one).
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + 301_000);
    expect((await b.refresh()).status).toBe('signed_in');
    expect(f.refresh).toHaveBeenCalledTimes(1); expect(f.refresh.mock.calls[0]![0].get('refresh_token')).toBe(token('e1'));
    expect(b.get().notice).toMatch(/could not save/);
  });

  it('a device whose vault write failed is revoked when the app quits', async () => {
    const f = issuer(); f.vault.failSet = true; const b = broker(f);
    expect((await b.signIn({ persist: true })).status).toBe('signed_in');
    expect(f.revoked).toEqual([]);
    await b.dispose();
    expect(f.revoked).toEqual([token('e1')]); expect(f.live.size).toBe(0);
  });

  it('a rotation whose vault write failed is revoked at quit too, with the newest token', async () => {
    const f = issuer(); seed(f); const b = broker(f);
    f.vault.failSet = true;
    expect((await b.restore()).status).toBe('signed_in');
    expect(b.get().notice).toMatch(/could not save/);
    await b.dispose();
    expect(f.revoked).toEqual([token(1)]); expect(f.live.size).toBe(0);
  });

  it('quitting does not wait long for a revocation that never answers', async () => {
    const f = issuer(); f.vault.failSet = true; const b = broker(f);
    await b.signIn({ persist: true });
    f.revoke.mockImplementation(() => new Promise<Response>(() => undefined));
    const started = Date.now(); await b.dispose(200);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('without an OS keychain the device still enrolls, lives in memory, refreshes there and is revoked at quit', async () => {
    const f = issuer(); f.vault.memoryOnly = true; const b = broker(f);
    expect(b.get()).toMatchObject({ keychain: false, deviceSignIn: true });
    const state = await b.signIn({ persist: true });
    expect(state).toMatchObject({ status: 'signed_in', persistent: true, keychain: false });
    expect(f.lastBrowserUrl()!.searchParams.get('client_id')).toBe('vocs-code-device');
    expect(f.enrollment).toHaveBeenCalledTimes(1);
    expect(f.vault.data.size).toBe(0); // nothing on disk
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + 301_000);
    expect((await b.refresh()).status).toBe('signed_in');
    expect(f.refresh).toHaveBeenCalledTimes(1); expect(f.vault.data.size).toBe(0);
    vi.useRealTimers();
    expect(f.revoked).toEqual([]);
    await b.dispose();
    expect(f.revoked).toEqual([token(2)]); expect(f.live.size).toBe(0); // the rotated, in-memory token
  });

  it('a record held in memory only (keychain gone) is used for this run and revoked at quit', async () => {
    const f = issuer(); seed(f); f.vault.memoryOnly = true;
    f.vault.memory.set(vocsAccountVaultId('staging'), f.vault.data.get(vocsAccountVaultId('staging'))!); f.vault.data.clear();
    const b = broker(f);
    expect((await b.restore()).status).toBe('signed_in');
    await b.dispose();
    expect(f.revoked).toEqual([token(1)]); expect(f.live.size).toBe(0);
  });

  it('cancel after the device exchange answered (while the SDK saves the tokens) revokes the grant', async () => {
    const f = issuer();
    const createOAuth = (options: Parameters<typeof createNativeMcpOAuth>[0]) => {
      const client = createNativeMcpOAuth(options);
      const save = client.provider.saveTokens.bind(client.provider);
      client.provider.saveTokens = (tokens) => { b.cancel(); return save(tokens); };
      return client;
    };
    const b = broker(f, { createOAuth });
    expect((await b.signIn({ persist: true })).status).toBe('signed_out');
    await vi.waitFor(() => expect(f.revoked).toEqual([token('e1')]));
    expect(f.live.size).toBe(0); expect(f.vault.set).not.toHaveBeenCalled();
  });

  it('refuses an oversized device exchange answer instead of buffering it', async () => {
    const f = issuer(); const original = f.enrollment.getMockImplementation()!;
    f.enrollment.mockImplementation(async (params) => Response.json({ ...await (await original(params)).json(), padding: 'x'.repeat(70 * 1024) }));
    const state = await broker(f).signIn({ persist: true });
    expect(state.status).toBe('signed_out'); expect(f.vault.set).not.toHaveBeenCalled(); expect(f.catalog).not.toHaveBeenCalled();
  });
});

describe('restore and refresh', () => {
  it('restores in the background, rotating the token into the vault before using it', async () => {
    const f = issuer(); const record = seed(f); const b = broker(f);
    const pending = b.restore();
    expect(b.get().status).toBe('restoring');
    const state = await pending;
    expect(state).toMatchObject({ status: 'signed_in', persistent: true, accountId: 'a'.repeat(64), deviceExpiresAt: record.deviceExpiresAt });
    expect(state.connections).toHaveLength(1);
    const next = stored(f)!.refreshToken as string;
    expect(next).not.toBe(record.refreshToken);
    expect(f.events.filter(e => !e.startsWith('vault:clear'))).toEqual([`refresh:${record.refreshToken}`, `vault:set:${vocsAccountVaultId('staging')}:${next}`, `catalog:at-1`]);
    expectNoSecrets([state], f);
  });

  it('with nothing kept, restore stays signed out without any request', async () => {
    const f = issuer(); const state = await broker(f).restore();
    expect(state.status).toBe('signed_out'); expect(f.network).not.toHaveBeenCalled();
  });

  it('Refresh during a restore joins it: one refresh grant, and both callers get the outcome', async () => {
    const f = issuer(); seed(f); const held = deferred<void>();
    const original = f.refresh.getMockImplementation()!;
    f.refresh.mockImplementation(async (params) => { await held.promise; return original(params); });
    const b = broker(f);
    const calls = [b.restore(), b.refresh(), b.refresh()];
    await vi.waitFor(() => expect(f.refresh).toHaveBeenCalledTimes(1));
    held.resolve();
    const states = await Promise.all(calls);
    expect(f.refresh).toHaveBeenCalledTimes(1);
    expect(states.map(state => state.status)).toEqual(['signed_in', 'signed_in', 'signed_in']);
  });

  it('Retry clicked twice from offline sends one refresh grant and both clicks see the result', async () => {
    const f = issuer(); seed(f); let online = false; const held = deferred<void>();
    const b = broker(f, { isOnline: () => online });
    expect((await b.restore()).status).toBe('offline');
    online = true;
    const original = f.refresh.getMockImplementation()!;
    f.refresh.mockImplementation(async (params) => { await held.promise; return original(params); });
    const retries = [b.refresh(), b.refresh()];
    await vi.waitFor(() => expect(f.refresh).toHaveBeenCalledTimes(1));
    held.resolve();
    expect((await Promise.all(retries)).map(state => state.status)).toEqual(['signed_in', 'signed_in']);
    expect(f.refresh).toHaveBeenCalledTimes(1);
  });

  it('Refresh pressed twice after expiry renews once', async () => {
    const f = issuer(); const b = broker(f); await b.signIn({ persist: true });
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + 301_000);
    const states = await Promise.all([b.refresh(), b.refresh()]);
    expect(f.refresh).toHaveBeenCalledTimes(1);
    expect(states.map(state => state.status)).toEqual(['signed_in', 'signed_in']);
  });

  it('a Hub 401 for a kept sign-in renews once before showing it connected', async () => {
    const f = issuer(); seed(f); f.catalog.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const b = broker(f); const pending = b.restore();
    const seen: string[] = [];
    const poll = setInterval(() => seen.push(b.get().status), 1);
    const state = await pending; clearInterval(poll);
    expect(state).toMatchObject({ status: 'signed_in', persistent: true, connections: [{ id: 'openrouter' }] }); expect(state.error).toBeUndefined();
    expect(f.refresh).toHaveBeenCalledTimes(2); expect(f.catalog).toHaveBeenCalledTimes(2);
    expect(seen.every(status => status === 'restoring')).toBe(true); // never "connected" before the catalog
  });

  it('a refresh after expiry rotates first, then reads the catalog with the new access token', async () => {
    const f = issuer(); const b = broker(f); await b.signIn({ persist: true });
    f.events.length = 0;
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + 301_000);
    expect((await b.refresh()).status).toBe('signed_in');
    expect(f.events).toEqual([`refresh:${token('e1')}`, `vault:set:${vocsAccountVaultId('staging')}:${token(2)}`, 'catalog:at-2']);
  });

  it('ends a kept sign-in and revokes both tokens when a rotation loses catalog:read', async () => {
    const f = issuer(); const record = seed(f);
    const rotate = f.refresh.getMockImplementation()!;
    f.refresh.mockImplementationOnce(async (params) => {
      const response = await rotate(params);
      return Response.json({ ...await response.json(), scope: 'speech:write' });
    });

    expect(await broker(f).restore()).toMatchObject({ status: 'signed_out', error: ENDED });
    expect(stored(f) === undefined, 'vault cleared').toBe(true);
    expect(f.catalog).not.toHaveBeenCalled();
    expect(f.revoked.includes(token(1)), 'returned rotation revoked').toBe(true);
    expect(f.revoked.includes(record.refreshToken), 'predecessor revoked').toBe(true);
    expect(f.live.size).toBe(0);
  });

  it('revokes a device issued at sign-in when catalog:read was not granted', async () => {
    const f = issuer();
    const enroll = f.enrollment.getMockImplementation()!;
    f.enrollment.mockImplementationOnce(async (params) => {
      const response = await enroll(params);
      return Response.json({ ...await response.json(), scope: 'speech:write' });
    });

    expect((await broker(f).signIn({ persist: true })).status).toBe('signed_out');
    expect(f.vault.set).not.toHaveBeenCalled();
    expect(f.catalog).not.toHaveBeenCalled();
    expect(f.revoked.includes(token('e1')), 'rejected enrollment revoked').toBe(true);
    expect(f.live.size).toBe(0);
  });

  it('invalid_grant clears the vault and says the sign-in ended', async () => {
    const f = issuer(); seed(f); f.live.clear(); // revoked on the account page
    const state = await broker(f).restore();
    expect(state).toMatchObject({ status: 'signed_out', error: ENDED });
    await vi.waitFor(() => expect(stored(f)).toBeUndefined());
    expect(f.catalog).not.toHaveBeenCalled();
  });

  it.each(['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'])('a failure before the request is sent (%s) is offline with Retry, keeping the vault', async (code) => {
    const f = issuer(); const record = seed(f); const original = f.network.getMockImplementation()!;
    f.network.mockImplementation(async (input, init) => { if (String(input).endsWith('/oauth2/token')) throw netError(code); return original(input, init); });
    const b = broker(f);
    const state = await b.restore();
    expect(state).toMatchObject({ status: 'offline', connections: [] }); expect(state.error).toBeUndefined();
    expect(stored(f)!.refreshToken).toBe(record.refreshToken); expect(f.vault.clear).not.toHaveBeenCalled();
    f.network.mockImplementation(original);
    expect((await b.refresh()).status).toBe('signed_in'); // Retry
  });

  it('is offline without sending anything when the OS reports no network', async () => {
    const f = issuer(); seed(f); let online = false;
    const b = broker(f, { isOnline: () => online });
    expect((await b.restore()).status).toBe('offline'); expect(f.refresh).not.toHaveBeenCalled();
    online = true; expect((await b.refresh()).status).toBe('signed_in');
  });

  it.each([503, 429])('%s temporarily_unavailable keeps the vault and offers Retry, revoking nothing', async (status) => {
    const f = issuer(); const record = seed(f); f.refresh.mockResolvedValueOnce(Response.json({ error: 'temporarily_unavailable' }, { status }));
    const b = broker(f); const state = await b.restore();
    expect(state.status).toBe('offline'); expect(state.error).toMatch(/temporarily unavailable/);
    expect(stored(f)!.refreshToken).toBe(record.refreshToken); expect(f.revoke).not.toHaveBeenCalled();
    expect((await b.refresh()).status).toBe('signed_in');
  });

  it.each([
    ['a reset after sending', async () => { throw netError('ECONNRESET'); }],
    ['an unexplained 500', async () => new Response('oops', { status: 500 })],
    ['invalid_request (device grants switched off again)', async () => Response.json({ error: 'invalid_request' }, { status: 400 })],
    ['a malformed 200', async () => Response.json({ access_token: 'x' })]
  ])('an unknown outcome (%s) is treated as ended', async (_name, failure) => {
    const f = issuer(); const record = seed(f); const original = f.network.getMockImplementation()!;
    f.network.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/oauth2/token')) { f.events.push('refresh'); return failure(); }
      return original(input, init);
    });
    const state = await broker(f).restore();
    expect(state).toMatchObject({ status: 'signed_out', error: ENDED });
    await vi.waitFor(() => expect(stored(f)).toBeUndefined());
    await vi.waitFor(() => expect(f.revoked).toContain(record.refreshToken)); // best effort
  });

  it('a timeout after sending is an unknown outcome too', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = issuer(); seed(f); const original = f.network.getMockImplementation()!;
    f.network.mockImplementation(async (input, init) => String(input).endsWith('/oauth2/token') ? new Promise<Response>(() => undefined) : original(input, init));
    const b = broker(f); const pending = b.restore();
    await vi.advanceTimersByTimeAsync(15_001);
    expect((await pending)).toMatchObject({ status: 'signed_out', error: ENDED });
  });

  it('a catalog failure after restore keeps the device and reports the connections error', async () => {
    const f = issuer(); seed(f); f.catalog.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const b = broker(f); const state = await b.restore();
    expect(state).toMatchObject({ status: 'signed_in', persistent: true, connections: [] }); expect(state.error).toMatch(/could not be loaded/);
    expect(stored(f)).toBeDefined();
    expect((await b.refresh()).connections).toHaveLength(1); // access token still valid: no new rotation
    expect(f.refresh).toHaveBeenCalledTimes(1);
  });

  it('ends at the absolute device expiry', async () => {
    const f = issuer(); const b = broker(f); await b.signIn({ persist: true });
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(b.get().deviceExpiresAt! + 1);
    expect(b.get()).toMatchObject({ status: 'signed_out', error: ENDED });
    await vi.waitFor(() => expect(stored(f)).toBeUndefined());
  });

  it('dispose (quit) keeps the vault so the next start restores', async () => {
    const f = issuer(); const b = broker(f); await b.signIn({ persist: true });
    await b.dispose(); expect(stored(f)).toBeDefined(); expect(f.vault.clear).not.toHaveBeenCalled();
    expect((await broker(f).restore()).status).toBe('signed_in');
  });
});

describe('tampered or foreign records', () => {
  it.each<[string, (f: Issuer) => void]>([
    ['another issuer', f => { seed(f, 'staging', { issuer: 'https://evil.invalid/api/auth' }); }],
    ['another client', f => { seed(f, 'staging', { clientId: 'vocs-code' }); }],
    ['another resource', f => { seed(f, 'staging', { resource: 'https://evil.invalid/api/connections' }); }],
    ['an extra field', f => { seed(f, 'staging', { tokenEndpoint: 'https://evil.invalid/token' }); }],
    ['a newer version', f => { seed(f, 'staging', { v: 2 }); }],
    ['an expired device', f => { seed(f, 'staging', { deviceExpiresAt: Date.now() - 1 }); }],
    ['an expiry past a year', f => { seed(f, 'staging', { deviceExpiresAt: Date.now() + 2 * YEAR }); }],
    ['a malformed token', f => { seed(f, 'staging', { refreshToken: 'short' }); }],
    ['broken JSON', f => { f.vault.data.set(vocsAccountVaultId('staging'), '{"v":1,'); }],
    ['the production record in the staging slot', f => { f.vault.data.set(vocsAccountVaultId('staging'), JSON.stringify({ ...seed(f, 'production') })); }]
  ])('ignores and removes %s without any request', async (_name, plant) => {
    const f = issuer('staging'); plant(f);
    const state = await broker(f).restore();
    expect(state.status).toBe('signed_out'); expect(f.network).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(stored(f, 'staging')).toBeUndefined());
  });
});

describe('sign-out', () => {
  it('clears the vault first, then revokes the refresh token with the device client', async () => {
    const f = issuer(); const b = broker(f); await b.signIn({ persist: true });
    f.events.length = 0;
    const state = await b.signOut();
    expect(state).toMatchObject({ status: 'signed_out', connections: [] }); expect(state.error).toBeUndefined();
    expect(f.events).toEqual([`vault:clear:${vocsAccountVaultId('staging')}`, `revoke:${token('e1')}`]);
    const params = f.revoke.mock.calls[0]![0];
    expect(Object.fromEntries(params)).toEqual({ client_id: 'vocs-code-device', token: token('e1'), token_type_hint: 'refresh_token' });
    expect((await broker(f).restore()).status).toBe('signed_out');
  });

  it('works offline: the vault is cleared and the user is told revocation was not confirmed', async () => {
    const f = issuer(); seed(f); const original = f.network.getMockImplementation()!;
    f.network.mockImplementation(async () => { throw netError('ENOTFOUND'); });
    const b = broker(f); expect((await b.restore()).status).toBe('offline');
    const state = await b.signOut();
    expect(state.status).toBe('signed_out'); expect(state.error).toMatch(/could not confirm.*revoked/);
    expect(stored(f)).toBeUndefined();
    f.network.mockImplementation(original);
  });

  it('signs out of a kept sign-in still restoring, and its late rotation is revoked, not stored', async () => {
    const f = issuer(); const record = seed(f); const held = deferred<void>();
    const original = f.refresh.getMockImplementation()!;
    // The issuer rotates on arrival; only its answer is late. Revoking the consumed token does nothing.
    f.refresh.mockImplementation(async (params) => { const answer = await original(params); await held.promise; return answer; });
    const b = broker(f); const restoring = b.restore();
    await vi.waitFor(() => expect(f.refresh).toHaveBeenCalledTimes(1));
    const out = await b.signOut();
    expect(out.status).toBe('signed_out'); expect(stored(f)).toBeUndefined();
    expect(f.revoked).toEqual([record.refreshToken]);
    held.resolve(); await restoring;
    await vi.waitFor(() => expect(f.revoked).toHaveLength(2));
    expect(f.live.size).toBe(0); // the rotated token was revoked too
    expect(stored(f)).toBeUndefined(); expect(f.vault.set).not.toHaveBeenCalled();
    expect(b.get().status).toBe('signed_out'); expect(f.catalog).not.toHaveBeenCalled();
  });

  it('switching accounts revokes the old device and keeps only the new record', async () => {
    const f = issuer(); const b = broker(f);
    await b.signIn({ persist: true }); await b.signOut();
    f.catalogAccount.id = 'b'.repeat(64);
    const state = await b.signIn({ persist: true });
    expect(state).toMatchObject({ status: 'signed_in', accountId: 'b'.repeat(64) });
    expect(stored(f)).toMatchObject({ deviceId: 'dev-2', refreshToken: token('e2') });
    expect(f.revoked).toEqual([token('e1')]);
  });

  it('signing in again from offline replaces the kept device after the new sign-in succeeds', async () => {
    const f = issuer(); const record = seed(f); let online = false;
    const b = broker(f, { isOnline: () => online, platform: 'linux' });
    expect((await b.restore()).status).toBe('offline');
    online = true;
    expect((await b.signIn({ persist: true })).status).toBe('signed_in');
    expect(f.enrollment.mock.calls[0]![0].get('device_name')).toBe('Vocs Code on Linux');
    expect(stored(f)).toMatchObject({ deviceId: 'dev-1' });
    await vi.waitFor(() => expect(f.revoked).toEqual([record.refreshToken]));
  });
});

describe('a new sign-in during a restore', () => {
  it('wins: the old device\'s late rotation is revoked and never overwrites the new record', async () => {
    const f = issuer(); seed(f); const held = deferred<void>();
    const original = f.refresh.getMockImplementation()!;
    f.refresh.mockImplementation(async (params) => { const answer = await original(params); await held.promise; return answer; });
    const b = broker(f); const restoring = b.restore();
    await vi.waitFor(() => expect(f.refresh).toHaveBeenCalledTimes(1));
    expect((await b.signIn({ persist: true })).status).toBe('signed_in');
    held.resolve(); await restoring;
    await vi.waitFor(() => expect(f.live.size).toBe(1)); // only the new device is still live
    expect(stored(f)).toMatchObject({ deviceId: 'dev-1', refreshToken: token('e1') });
    expect(b.get()).toMatchObject({ status: 'signed_in', persistent: true });
  });
});

describe('realm separation', () => {
  it('keeps staging and production slots independent', async () => {
    const vault = memoryVault();
    const staging = issuer('staging', vault); const production = issuer('production', vault);
    const prodRaw = JSON.stringify({ planted: 'production slot' });
    vault.data.set(vocsAccountVaultId('production'), prodRaw);
    const stagingBroker = broker(staging);
    await stagingBroker.signIn({ persist: true });
    expect(stored(staging, 'staging')).toMatchObject({ issuer: VOCS_REALMS.staging.issuer });
    await stagingBroker.signOut();
    expect(vault.data.get(vocsAccountVaultId('production'))).toBe(prodRaw);
    expect(production.network).not.toHaveBeenCalled();
    // A production broker never reads, uses or clears the staging slot.
    await broker(staging).signIn({ persist: true });
    const stagingRaw = vault.data.get(vocsAccountVaultId('staging'));
    expect((await broker(production).restore()).status).toBe('signed_out');
    expect(vault.data.get(vocsAccountVaultId('staging'))).toBe(stagingRaw);
    expect(production.urls.every(url => !url.includes('staging'))).toBe(true);
  });
});

describe('no token reaches the renderer, the logs or the SDK', () => {
  it('every state across a full lifecycle is free of token material', async () => {
    const f = issuer(); seed(f); const b = broker(f); const seen: VocsAccountState[] = [];
    seen.push(b.get(), await b.restore(), b.get());
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + 301_000);
    seen.push(await b.refresh(), await b.signOut(), await b.signIn({ persist: true }), await b.signOut());
    vi.useRealTimers();
    expectNoSecrets(seen, f);
  });

  it('the SDK provider never holds the refresh token; the device grant is handed over once', async () => {
    const f = issuer();
    const client = createNativeMcpOAuth({ resource: f.T.resource, issuer: f.T.issuer, scopes: ['catalog:read'], clientId: 'vocs-code-device', callbackPath: '/oauth/vocs', maxTokenAgeSeconds: 300, openExternal: f.browser, fetch: f.network as typeof fetch, timeoutMs: 2000, deviceName: 'Vocs Code on macOS' });
    await client.authorize();
    expect(f.enrollment.mock.calls[0]![0].get('device_name')).toBe('Vocs Code on macOS');
    const held = await client.provider.tokens();
    expect(held).toBeDefined(); expect(held!.refresh_token).toBeUndefined();
    expect(JSON.stringify(client.credentialSnapshot())).not.toContain(token('e1'));
    expect(client.takeDeviceGrant()).toMatchObject({ refreshToken: token('e1'), deviceId: 'dev-1' });
    expect(client.takeDeviceGrant()).toBeUndefined();
    client.clear();
  });

  it('rejects a device name outside the contract', () => {
    expect(() => createNativeMcpOAuth({ resource: VOCS_REALMS.staging.resource, issuer: VOCS_REALMS.staging.issuer, scopes: ['catalog:read'], openExternal: async () => undefined, deviceName: 'x'.repeat(61) })).toThrow(/device name/);
  });
});
