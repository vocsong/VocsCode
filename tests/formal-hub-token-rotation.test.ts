/**
 * L3 formal check (bounded fast-check model): one refresh in flight per current grant; persist
 * the newest accepted rotation before use, and attempt revocation for unwanted grants.
 * Covers the real Hub and account brokers with stubbed networking and vault. Not covered:
 * native OAuth, real networking or keychains, issuer-side revocation, vault write failures, or
 * every scheduler interleaving.
 */
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import type { NativeMcpOAuth, NativeMcpOAuthOptions } from '../src/main/mcp/oauth';
import { createVocsAccount, VOCS_REALMS, vocsAccountVaultId, type VocsAccountVault } from '../src/main/vocs-account';
import { createVocsHub, vocsHubVaultId } from '../src/main/vocs-hub';
import type { VocsAccountConnection } from '../src/shared/vocs-account';

// Keep scheduling independent of sockets. The real proxy still handles the request stream,
// authenticates its session capability and picks the access token for the upstream request.
let receive: (req: unknown, res: unknown) => void;
vi.mock('node:http', async (original) => ({
  ...await original<typeof import('node:http')>(),
  createServer: (handle: typeof receive) => {
    receive = handle;
    return Object.assign(new EventEmitter(), {
      listen: (_port: number, _host: string, ready: () => void) => queueMicrotask(ready),
      address: () => ({ port: 12345 }),
      close: (done: () => void) => done(),
    });
  },
}));

const realm = 'staging';
const target = VOCS_REALMS[realm];
const accountId = 'a'.repeat(64);
const connection: VocsAccountConnection = {
  id: 'openrouter', name: 'OpenRouter', transport: 'streamable-http', resource: `${target.hub}/openrouter`,
  authorizationServer: target.hub, authorization: 'oauth_required', accountScopes: ['models:read', 'speech:write'],
  executionReadiness: 'not_checked',
};
const catalog = {
  version: 1, account: { id: accountId, identityIssuer: target.identityIssuer }, connections: [connection],
  policy: { authorizationRequiredPerResource: true, localServersSynced: false, offlineCloudAccess: false },
};
const refreshToken = (version: number) => `synthetic_refresh_${String(version).padStart(24, '0')}`;
const accessToken = (version: number) => `synthetic_access_${version}`;
const quiesce = () => new Promise<void>((resolve) => setImmediate(resolve));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

type Kind = 'Hub' | 'account';
type Reply = 'rotate' | 'invalid grant' | 'lose required scope';

function fixture(kind: Kind) {
  const hub = kind === 'Hub';
  const slot = hub ? vocsHubVaultId(realm, 'openrouter') : vocsAccountVaultId(realm);
  const refreshUrl = hub ? `${target.hub}/oauth/token` : `${target.issuer}/oauth2/token`;
  const revokeUrl = hub ? refreshUrl : `${target.issuer}/oauth2/revoke`;
  const resource = hub ? connection.resource : target.resource;
  const scope = hub ? 'models:read speech:write' : 'catalog:read';
  const epoch = Date.UTC(2026, 11, 1);
  let now = epoch;
  let online = true;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const expires = epoch + 86_400_000;
  const data = new Map<string, string>();
  const savedToken = () => {
    const raw = data.get(slot);
    return raw === undefined ? undefined : (JSON.parse(raw) as { refreshToken: string }).refreshToken;
  };
  const writes: (string | undefined)[] = [];
  const uses: { authorization: string | null; saved: string | undefined }[] = [];
  const revoked = new Set<string | null>();
  const requests: (string | null)[] = [];
  const pending = new Map<number, ReturnType<typeof deferred<Response>>>();
  const authorizations = new Map<number, (version: number) => void>();
  const tasks: Promise<unknown>[] = [];
  let authorizing: number | undefined;
  const vault: VocsAccountVault = {
    get: async (id) => data.get(id),
    set: async (id, value) => { data.set(id, value); writes.push(savedToken()); },
    clear: async (id) => { data.delete(id); },
    isMemoryOnly: () => false,
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === resource) {
      uses.push({ authorization: new Headers(init?.headers).get('authorization'), saved: savedToken() });
      return hub ? new Response(null, { status: 202 }) : Response.json(catalog);
    }
    const body = new URLSearchParams(String(init?.body));
    if (url === refreshUrl && body.get('grant_type') === 'refresh_token') {
      const answer = deferred<Response>();
      pending.set(requests.length, answer);
      requests.push(body.get('refresh_token'));
      return answer.promise;
    }
    if (url === revokeUrl && body.has('token')) {
      revoked.add(body.get('token'));
      return new Response(null, { status: 200 });
    }
    throw new Error(`Unexpected fake endpoint: ${url}`);
  };
  const token = (version: number) => ({ access_token: accessToken(version), token_type: 'Bearer', expires_in: 300, scope });
  const createOAuth = (options: NativeMcpOAuthOptions): NativeMcpOAuth => {
    const grantId = authorizing;
    if (grantId === undefined) throw new Error('Unexpected OAuth start');
    const ready = deferred<void>();
    let closed = false;
    let issued: number | undefined;
    const clientId = `hub-client-${grantId}`;
    const deviceId = `device-${grantId}`;
    authorizations.set(grantId, (version) => {
      issued = version;
      // Match the native controller's boundary contract: it hands a cancelled exchange's grant
      // to the broker via the abandoned-grant callback, not via take*Grant().
      if (closed) {
        if (hub) options.onAbandonedRefreshGrant?.({ clientId, refreshToken: refreshToken(version) });
        else options.onAbandonedDeviceGrant?.({ deviceId, deviceExpiresAt: expires, refreshToken: refreshToken(version) });
      }
      ready.resolve(undefined);
    });
    return {
      resource: options.resource, fetch, provider: { redirectUrl: undefined, clientMetadata: { redirect_uris: [] },
        clientInformation: () => undefined, tokens: () => undefined, saveTokens: () => {},
        redirectToAuthorization: () => {}, saveCodeVerifier: () => {}, codeVerifier: () => '' },
      transport: () => { throw new Error('Unexpected OAuth transport'); },
      authorize: async () => { await ready.promise; },
      credentialSnapshot: () => issued === undefined ? undefined : { token: token(issued), expiresAt: now + 300_000 },
      takeRefreshGrant: () => issued === undefined || closed ? undefined : { clientId, refreshToken: refreshToken(issued) },
      takeDeviceGrant: () => issued === undefined || closed ? undefined : { deviceId, deviceExpiresAt: expires, refreshToken: refreshToken(issued) },
      clear: () => { closed = true; },
    };
  };
  const options: Parameters<typeof createVocsHub>[0] = {
    realm, vault, fetch, createOAuth, isOnline: () => online, openExternal: async () => {},
  };
  const hubBroker = hub ? createVocsHub(options) : undefined;
  const account = hub ? undefined : createVocsAccount(options);
  return {
    savedToken, writes, uses, revoked, requests, pending,
    hubStatus: () => hubBroker?.states().find(({ id }) => id === connection.id)?.status,
    start(id: number) {
      authorizing = id;
      tasks.push(hubBroker ? hubBroker.connect(connection, accountId) : account?.signIn({ persist: true }) ?? Promise.resolve());
    },
    finish(id: number, version: number) {
      const finish = authorizations.get(id);
      if (!finish) throw new Error('No pending OAuth exchange');
      authorizations.delete(id);
      finish(version);
    },
    async end() {
      if (hubBroker) await hubBroker.disconnect('openrouter');
      else await account?.signOut();
    },
    expire() { now += 301_000; },
    setOnline(value: boolean) { online = value; },
    async use() {
      if (account) { tasks.push(account.refresh()); return; }
      const def = (await hubBroker?.servers())?.[0]?.def;
      if (def?.transport !== 'http' || !def.url) return;
      const url = new URL(def.url);
      const req = Object.assign(Readable.from([Buffer.from('{}')]), {
        method: 'POST', url: url.pathname,
        headers: { host: url.host, authorization: def.headers?.Authorization, 'content-type': 'application/json' },
      });
      const done = deferred<void>();
      const res = Object.assign(new EventEmitter(), {
        writeHead: () => {}, end: () => done.resolve(undefined), destroy: () => done.resolve(undefined),
      });
      tasks.push(done.promise);
      receive(req, res);
    },
    reply(request: number, grant: number, version: number, reply: Reply) {
      const wait = pending.get(request);
      if (!wait) throw new Error('No pending refresh');
      pending.delete(request);
      wait.resolve(reply === 'invalid grant' ? Response.json({ error: 'invalid_grant' }, { status: 400 }) : Response.json({
        ...token(version), ...(reply === 'lose required scope' ? { scope: 'speech:write' } : {}),
        refresh_token: refreshToken(version), device_id: `device-${grant}`, device_expires_at: expires,
      }));
    },
    async dispose() {
      try {
        await this.end();
        for (const [id] of authorizations) this.finish(id, id);
        for (const [request] of pending) this.reply(request, 0, 0, 'invalid grant');
        await Promise.all(tasks);
        if (hubBroker) await hubBroker.dispose();
        else await account?.dispose();
      } finally { clock.mockRestore(); }
    },
  };
}

const actions = ['start', 'finish oldest', 'finish newest', 'end', 'expire', 'use', 'online', 'offline',
  'rotate', 'invalid grant', 'lose required scope'] as const;
type Action = typeof actions[number];
const action = fc.constantFrom(...actions);

async function run(kind: Kind, steps: Action[]) {
  const real = fixture(kind);
  // Version labels come from the command index (the model issuer), not broker state.
  // A disconnected grant can still have a reply to drain after a different grant takes over.
  let signingIn: number | undefined;
  let current: { grant: number; version: number; fresh: boolean } | undefined;
  let online = true;
  const signIns: number[] = [];
  const flights: { grant: number; request: number; callers: number }[] = [];
  const sent: string[] = [];
  const saved: string[] = [];
  const used: { authorization: string; saved: string }[] = [];
  const revoked = new Set<string>();
  const use = (version: number) => used.push({ authorization: `Bearer ${accessToken(version)}`, saved: refreshToken(version) });
  try {
    for (const [version, step] of steps.entries()) {
      switch (step) {
        case 'start':
          if (current || signingIn !== undefined) break;
          signingIn = version;
          signIns.push(version);
          real.start(version);
          break;
        case 'finish oldest':
        case 'finish newest': {
          const grant = step === 'finish oldest' ? signIns.shift() : signIns.pop();
          if (grant === undefined) break;
          real.finish(grant, version);
          if (grant !== signingIn) revoked.add(refreshToken(version));
          else {
            signingIn = undefined;
            current = { grant, version, fresh: true };
            saved.push(refreshToken(version));
            if (kind === 'account') use(version); // Sign-in reads the catalog.
          }
          break;
        }
        case 'end':
          await real.end();
          if (current) revoked.add(refreshToken(current.version));
          current = undefined;
          signingIn = undefined;
          break;
        case 'expire':
          real.expire();
          if (current) current.fresh = false;
          break;
        case 'online':
        case 'offline':
          online = step === 'online';
          real.setOnline(online);
          break;
        case 'use': {
          await real.use();
          if (!current) break;
          const flight = flights.find(({ grant }) => grant === current?.grant);
          if (flight) flight.callers++;
          else if (current.fresh) use(current.version);
          else if (online) {
            flights.push({ grant: current.grant, request: sent.length, callers: 1 });
            sent.push(refreshToken(current.version)); // Observable probe of the in-memory refresh token.
          }
          break;
        }
        case 'rotate':
        case 'invalid grant':
        case 'lose required scope': {
          const flight = flights.shift();
          if (!flight) break;
          real.reply(flight.request, flight.grant, version, step);
          if (step !== 'invalid grant' && (step !== 'rotate' || current?.grant !== flight.grant)) revoked.add(refreshToken(version));
          if (current?.grant !== flight.grant) break;
          if (step !== 'rotate') current = undefined;
          else {
            current = { grant: flight.grant, version, fresh: true };
            saved.push(refreshToken(version));
            const count = kind === 'Hub' ? flight.callers : 1;
            for (let i = 0; i < count; i++) use(version);
          }
          break;
        }
      }
      // A turn drains all local I/O continuations; only the explicitly held replies remain.
      await quiesce();
      const at = `after step ${version}: ${step}`;
      expect(real.requests, `${at}: refreshes (one flight and newest in-memory refresh token)`).toEqual(sent);
      expect([...real.pending.keys()], `${at}: outstanding requests`).toEqual(flights.map(({ request }) => request));
      expect(real.writes, `${at}: vault write history`).toEqual(saved);
      expect(real.savedToken(), `${at}: vault token`).toBe(current && refreshToken(current.version));
      expect(real.uses, `${at}: access token and vault at first use`).toEqual(used);
      for (const token of revoked) {
        const label = Number(token.slice('synthetic_refresh_'.length));
        expect(real.revoked.has(token), `${at}: discarded version ${label} must be revoked`).toBe(true);
      }
      if (current) expect(real.revoked, `${at}: live grant must not be revoked`).not.toContain(refreshToken(current.version));
    }
  } finally { await real.dispose(); }
}

it.each(['Hub', 'account'] as const)('L3: %s keeps only the newest live grant', async (kind) => {
  await fc.assert(fc.asyncProperty(fc.array(action, { maxLength: 24 }), async (steps) => run(kind, steps)), {
    numRuns: 64,
    seed: process.env.CI ? 20261201 : undefined,
    examples: [[[
      'start', 'finish newest', 'expire', 'use', 'use', 'rotate', 'expire', 'offline', 'use', 'online',
      'use', 'end', 'start', 'finish newest', 'rotate', 'end', 'start', 'end', 'start', 'finish newest', 'finish oldest',
    ]]],
  });
});

it('disconnects and revokes both Hub tokens after a rotation loses models:read', async () => {
  const real = fixture('Hub');
  try {
    real.start(0);
    await quiesce();
    real.finish(0, 1);
    await quiesce();
    expect(real.hubStatus()).toBe('connected');
    real.expire();
    await real.use();
    await quiesce();
    real.reply(0, 0, 4, 'lose required scope');
    await quiesce();

    expect(real.hubStatus()).toBe('disconnected');
    expect(real.savedToken() === undefined, 'vault cleared').toBe(true);
    expect(real.uses).toHaveLength(0);
    expect(real.revoked.has(refreshToken(1)), 'predecessor revoked').toBe(true);
    expect(real.revoked.has(refreshToken(4)), 'returned rotation revoked').toBe(true);
  } finally { await real.dispose(); }
});

// Exercise terminal replies in every run, rather than relying on random commands to reach one.
it.each(['Hub', 'account'] as const)('L3: %s revokes a rotation when renewal ends the grant', async (kind) => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom<Action>('use', 'online'), { maxLength: 18 }), async (calls) => {
    await run(kind, ['start', 'finish newest', 'expire', 'use', ...calls, 'lose required scope']);
  }), {
    numRuns: 64,
    seed: process.env.CI ? 20261201 : undefined,
    examples: [[['use', 'use']]],
  });
});
