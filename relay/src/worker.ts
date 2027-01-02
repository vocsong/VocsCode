/** Vocs relay (docs/RELAY.md): opaque e2e frames and tenant state live in one Hub Durable
 *  Object per account. The landing signs Vocs account assertions; device ids carry a MACed
 *  routing hint, but every selected Hub still verifies the device's proof-of-possession token. */
import type { RelayStorage, RelayStore } from './core';
import { ENROLL_GRANT_TTL_MS, hashToken, PairError } from './core';
import { accountIdFromDeviceId, ACCOUNT_ASSERTION_HEADER, INTERNAL_ACCOUNT_AUTH_HEADER, INTERNAL_ACCOUNT_ID_HEADER, isAccountId, isLegacyAccountId, LEGACY_ACCOUNT_ID, verifyAccountAssertion } from './account';
import { admit, edgeLimited, forwardAdmitted } from './edge';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { computeIngress } from './bot-compute-session';
import { lookupEnrollment, type ComputeLeases } from './compute-registry';
import { computeAccountHint, computeRouteAccount } from '../../src/shared/compute-host-id';
import { upgradeCompute } from './bot-compute-upgrade';
import { HubRouter, type SocketRegistry } from './hub';
import { CONTROL_DISCOVERY_INTERNAL_PATH, CONTROL_INTERNAL_PATH, CONTROL_PATH, CONTROLLER_ASSERTION_HEADER, controlHttpError, controlJson, readControlBytes, verifyControllerAssertion } from './control-auth';
import { ControlHostBridge } from './control-host';
import { ControlMcpGateway } from './control-mcp';
import { FixedWindowLimiter } from './rate';
import { legacyAppRedirect } from './legacy-app';
import { authorizeSocket, BROADCAST_TAG, handleHttp, json, type RouteContext } from './routes';

const ACCOUNT_STORAGE_KEY = '__vocs_account_id__';
const DIRECTORY_NAME = 'connect-enrollment-v1';
const DIRECTORY_KEY_PREFIX = 'nonce:';
/** Directory → Hub only: the revocation epoch a forwarded redemption's pointer was bound under. The
 *  public Worker strips every `x-vocs-internal-*` header, so no caller can set it. */
const INTERNAL_ENROLL_EPOCH_HEADER = 'x-vocs-internal-enroll-epoch';
const EPOCH = /^(0|[1-9][0-9]{0,14})$/;
const NONCE_HASH = /^[0-9a-f]{64}$/;
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const encoder = new TextEncoder();

function hasDeviceRouteSecret(secret: string | undefined): secret is string {
  return !!secret && encoder.encode(secret).byteLength >= 32;
}

export interface Env {
  HUB: DurableObjectNamespace;
  ENROLLMENTS: DurableObjectNamespace;
  /** The incumbent account id; untagged, already-issued device ids remain here. */
  RELAY_ACCOUNT: string;
  /** Legacy/manual enrollment secret. New computers use the signed-in owner grant. */
  ENROLL_TOKEN: string;
  /** Shared only by the landing and relay Workers; verifies the landing's signed account assertions. */
  ACCOUNT_ASSERTION_SECRET?: string;
  /** Opt-in only after security + real-client qualification; unset in production config. */
  CONTROL_MCP_ENABLED?: string;
  /** Independent security hold. No production binding by default. */
  BOT_COMPUTE_ENABLED?: string;
  COMPUTE_LEASES?: ComputeLeases;
  /** Binding-only Vocs Code discovery; does not enable the legacy public-path dispatch. */
  CONTROL_DISCOVERY_ENABLED?: string;
  /** Relay-only HMAC key for device-id route hints. Keep stable until a device-id migration. */
  DEVICE_ROUTE_SECRET?: string;
  /** Edge rate limits (wrangler.jsonc `ratelimits`); absent from configs that predate them. */
  PAIR_LIMIT?: RateLimit;
  POLL_LIMIT?: RateLimit;
  TOKEN_LIMIT?: RateLimit;
  DEVICE_LIMIT?: RateLimit;
  ADDRESS_LIMIT?: RateLimit;
}

function storageAdapter(storage: DurableObjectStorage | DurableObjectTransaction): RelayStorage {
  return {
    get: (key) => storage.get(key),
    put: (key, value) => storage.put(key, value),
    delete: async (key) => { await storage.delete(key); },
    list: async <T,>(prefix: string) => {
      const out: Array<[string, T]> = [];
      let cursor = await storage.list({ prefix, limit: 100 });
      while (true) {
        for (const [key, value] of cursor) out.push([key, value as T]);
        if (cursor.size < 100) break;
        cursor = await storage.list({ prefix, startAfter: [...cursor.keys()].at(-1), limit: 100 });
      }
      return out;
    }
  };
}

function relayStore(state: DurableObjectState): RelayStore {
  return {
    ...storageAdapter(state.storage),
    transaction: (work) => state.storage.transaction((tx) => work(storageAdapter(tx)))
  };
}

/** One account's sockets, registry, pairing codes, rate counters, queues and mirror. The account
 *  id is pinned in storage on first access so a Worker routing bug cannot reuse one Hub for tenants. */
export class Hub {
  private readonly store: RelayStore;
  private readonly rate = new FixedWindowLimiter();
  private readonly controlHosts: ControlHostBridge<WebSocket>;
  private readonly control: ControlMcpGateway<WebSocket>;
  private compute?: ReturnType<typeof computeIngress>;
  private accountId: string | null = null;
  private accountInit: Promise<boolean> | null = null;

  constructor(private readonly state: DurableObjectState, private readonly env: Env) {
    this.store = relayStore(state);
    this.controlHosts = new ControlHostBridge({ store: this.store, sockets: this.sockets() });
    this.control = new ControlMcpGateway(this.store, this.controlHosts);
  }

  private sockets(): SocketRegistry<WebSocket> {
    return {
      byTag: (tag) => this.state.getWebSockets(tag),
      tags: (ws) => this.state.getTags(ws),
      attachment: (ws) => ws.deserializeAttachment(),
      attach: (ws, value) => ws.serializeAttachment(value),
      isOpen: (ws) => ws.readyState === WebSocket.OPEN
    };
  }

  private async pinAccount(accountId: string): Promise<boolean> {
    if (!isAccountId(accountId)) return false;
    if (this.accountId !== null) return this.accountId === accountId;
    this.accountInit ??= (async () => {
      const existing = await this.state.storage.get<string>(ACCOUNT_STORAGE_KEY);
      if (existing !== undefined && existing !== accountId) return false;
      if (existing === undefined) await this.state.storage.put(ACCOUNT_STORAGE_KEY, accountId);
      this.accountId = accountId;
      return true;
    })();
    return (await this.accountInit) && this.accountId === accountId;
  }

  private async storedAccount(): Promise<string | null> {
    if (this.accountId) return this.accountId;
    const value = await this.state.storage.get<string>(ACCOUNT_STORAGE_KEY);
    if (!isAccountId(value)) return null;
    this.accountId = value;
    return value;
  }

  private controlSocketsEnabled(): boolean {
    return this.env.CONTROL_MCP_ENABLED === '1' || this.env.CONTROL_DISCOVERY_ENABLED === '1';
  }

  private router(accountId: string): HubRouter<WebSocket> {
    return new HubRouter({
      store: this.store,
      accountId,
      deviceRouteSecret: this.env.DEVICE_ROUTE_SECRET,
      now: Date.now,
      sockets: this.sockets(),
      controlResponse: this.controlSocketsEnabled()
        ? (ws, hostId, raw) => this.controlHosts.response(ws, hostId, accountId, raw).catch(() => this.controlHosts.closed(ws))
        : undefined
    });
  }

  private context(request: Request, accountId: string, enrollBindingEpoch?: number): RouteContext {
    return {
      store: this.store,
      accountId,
      enrollToken: this.env.ENROLL_TOKEN,
      accountAuthenticated: request.headers.get(INTERNAL_ACCOUNT_AUTH_HEADER) === '1',
      deviceRouteSecret: this.env.DEVICE_ROUTE_SECRET,
      ...(enrollBindingEpoch === undefined ? {} : { enrollBindingEpoch }),
      bindEnrollment: async (input) => {
        const directory = this.env.ENROLLMENTS.get(this.env.ENROLLMENTS.idFromName(DIRECTORY_NAME));
        const response = await directory.fetch(new Request('https://enrollments/bind', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input)
        }));
        if (response.ok) return;
        const body = await response.json().catch(() => ({})) as { error?: unknown };
        if (body.error === 'used') throw new PairError('used');
        throw new Error('enrollment directory unavailable');
      },
      now: Date.now(),
      ip: request.headers.get('cf-connecting-ip'),
      rate: this.rate,
      sockets: (tag) => this.state.getWebSockets(tag)
    };
  }

  async fetch(request: Request): Promise<Response> {
    const accountId = request.headers.get(INTERNAL_ACCOUNT_ID_HEADER) ?? '';
    const url = new URL(request.url);
    if (url.pathname === '/__internal/compute/lookup') {
      if (this.env.BOT_COMPUTE_ENABLED !== '1' || request.method !== 'POST' ||
          await this.state.storage.get(ACCOUNT_STORAGE_KEY) !== accountId) return Response.json(null);
      return Response.json(await lookupEnrollment(this.store, accountId, await request.text()));
    }
    if (url.pathname === CONTROL_INTERNAL_PATH || url.pathname === CONTROL_DISCOVERY_INTERNAL_PATH) {
      const discovery = url.pathname === CONTROL_DISCOVERY_INTERNAL_PATH;
      if ((discovery ? this.env.CONTROL_DISCOVERY_ENABLED : this.env.CONTROL_MCP_ENABLED) !== '1') return controlJson({ error: 'not found' }, 404);
      if (!(await this.pinAccount(accountId))) return controlJson({ error: 'invalid account' }, 403);
      return this.control.handle(request, accountId, this.env.ACCOUNT_ASSERTION_SECRET, discovery ? 'discovery' : 'internal');
    }
    if (!(await this.pinAccount(accountId))) return json({ error: 'invalid account' }, 403);
    if (url.pathname.startsWith('/v1/compute/')) {
      const secret = this.env.ACCOUNT_ASSERTION_SECRET;
      if (this.env.BOT_COMPUTE_ENABLED !== '1' || !secret || isLegacyAccountId(accountId) ||
          await verifyAccountAssertion(request, secret) !== accountId) return json({ error: 'not authenticated' }, 403);
      const leases = this.env.COMPUTE_LEASES;
      if (!leases) return json({ error: 'not found' }, 404);
      this.compute ??= computeIngress({ store: this.store, accountId, secret, leases });
      return upgradeCompute(request, this.compute);
    }
    // Only the bound EnrollmentDirectory may reach this private subroute. The public Worker refuses
    // /v1/__internal/* before it can select a Hub and strips all internal headers on normal routes.
    if (url.pathname.startsWith('/__internal/')) {
      if (url.pathname !== '/__internal/enroll/redeem' || request.method !== 'POST') return json({ error: 'not found' }, 404);
      url.pathname = '/enroll/redeem';
      const headers = new Headers(request.headers);
      const body = await request.arrayBuffer();
      // A malformed epoch never matches the account's, so the redemption stays pending.
      const epoch = request.headers.get(INTERNAL_ENROLL_EPOCH_HEADER);
      const bindingEpoch = epoch === null ? undefined : EPOCH.test(epoch) ? Number(epoch) : -1;
      return handleHttp(new Request(url.toString(), { method: 'POST', headers, body }), this.context(request, accountId, bindingEpoch));
    }
    if (url.pathname === '/ws/host' || url.pathname === '/ws/client') {
      // Do not burn a single-use ticket for a plain GET or malformed upgrade.
      if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405);
      if (request.headers.get('upgrade')?.toLowerCase().trim() !== 'websocket') {
        return json({ error: 'upgrade required' }, 426, { upgrade: 'websocket' });
      }
      const kind = url.pathname === '/ws/host' ? 'host' : 'client';
      const auth = await authorizeSocket(kind, request, this.context(request, accountId));
      if (!auth.ok) return json({ error: auth.error }, auth.status);
      const pair = new WebSocketPair();
      // Tags are Hub-local: distinct account Durable Objects cannot fan out across tenants.
      this.state.acceptWebSocket(pair[1], [`${kind}:${auth.deviceId}`, BROADCAST_TAG[kind]]);
      if (kind === 'host' && this.controlSocketsEnabled()) this.controlHosts.opened(pair[1], auth.deviceId);
      // Revocation may commit after ticket consumption but before acceptance; re-check before drain.
      if (kind === 'client') await this.router(accountId).clientOpened(pair[1], auth.deviceId);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return handleHttp(request, this.context(request, accountId));
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const accountId = await this.storedAccount();
    if (accountId) await this.router(accountId).message(ws, message);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.controlHosts.closed(ws);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.controlHosts.closed(ws);
    const accountId = await this.storedAccount();
    if (accountId) this.router(accountId).closed(ws);
    // This Worker's compatibility date predates automatic close-frame replies. 1005/1006 are
    // reported for a peer that vanished without a close frame and may never be sent back.
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // Already closed.
    }
  }
}

interface EnrollmentBinding {
  accountId: string;
  expiresAt: number;
  /** The account's revocation epoch when the owner granted it (absent on older pointers: 0). The
   *  tenant Hub refuses a pointer from before its last revoke all. */
  epoch?: number;
}

/** Short-lived global nonce-hash → account pointer for the desktop's nonce-only redemption poll.
 *  It contains no device credentials or session data; the tenant Hub retains the grant itself. */
export class EnrollmentDirectory {
  private readonly store: RelayStore;

  constructor(state: DurableObjectState, private readonly env: Env) {
    this.store = relayStore(state);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/bind' && request.method === 'POST') return this.bind(request);
    if (url.pathname === '/enroll/redeem' && request.method === 'POST') return this.redeem(request);
    return json({ error: 'not found' }, 404);
  }

  private async bind(request: Request): Promise<Response> {
    try {
      const input = await request.json() as Partial<EnrollmentBinding> & { nonceHash?: unknown };
      const now = Date.now();
      const accountId = input.accountId;
      const expiresAt = input.expiresAt;
      const nonceHash = input.nonceHash;
      const epoch = input.epoch ?? 0;
      if (typeof nonceHash !== 'string' || !NONCE_HASH.test(nonceHash) || !isAccountId(accountId) ||
          typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= now ||
          expiresAt > now + ENROLL_GRANT_TTL_MS + 60_000 ||
          typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) return json({ error: 'invalid' }, 400);
      const key = `${DIRECTORY_KEY_PREFIX}${nonceHash}`;
      await this.store.transaction(async (tx) => {
        const current = await tx.get<EnrollmentBinding>(key);
        if (current && current.expiresAt > now && current.accountId !== accountId) throw new PairError('used');
        await tx.put(key, { accountId, expiresAt, epoch } satisfies EnrollmentBinding);
        for (const [stale, record] of await tx.list<EnrollmentBinding>(DIRECTORY_KEY_PREFIX)) {
          if (now >= record.expiresAt) await tx.delete(stale);
        }
      });
      return json({ ok: true }, 200, { 'cache-control': 'no-store' });
    } catch (error) {
      if (error instanceof PairError && error.code === 'used') return json({ error: 'used' }, 409);
      if (error instanceof SyntaxError) return json({ error: 'invalid' }, 400);
      return json({ error: 'directory unavailable' }, 500);
    }
  }

  private async redeem(request: Request): Promise<Response> {
    let body: Record<string, unknown>;
    try {
      const value = await request.json() as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) return json({ error: 'invalid' }, 400);
      body = value as Record<string, unknown>;
    } catch {
      return json({ error: 'invalid' }, 400);
    }
    if (typeof body.nonce !== 'string' || !NONCE.test(body.nonce)) return json({ error: 'invalid' }, 400);
    const nonceHash = await hashToken(body.nonce);
    const binding = await this.store.get<EnrollmentBinding>(`${DIRECTORY_KEY_PREFIX}${nonceHash}`);
    if (!binding || Date.now() >= binding.expiresAt) return json({ status: 'pending' }, 200, { 'cache-control': 'no-store' });
    const hub = this.env.HUB.get(this.env.HUB.idFromName(binding.accountId));
    const internal = new Request('https://hub/__internal/enroll/redeem', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [INTERNAL_ACCOUNT_ID_HEADER]: binding.accountId,
        [INTERNAL_ENROLL_EPOCH_HEADER]: String(typeof binding.epoch === 'number' && Number.isSafeInteger(binding.epoch) && binding.epoch >= 0 ? binding.epoch : 0)
      },
      body: JSON.stringify(body)
    });
    return hub.fetch(internal);
  }
}

async function routeAccount(request: Request, env: Env): Promise<{ accountId: string; authenticated: boolean } | Response> {
  const url = new URL(request.url);
  const legacyAccount = isLegacyAccountId(env.RELAY_ACCOUNT) ? env.RELAY_ACCOUNT : LEGACY_ACCOUNT_ID;
  const hasAssertion = request.headers.has(ACCOUNT_ASSERTION_HEADER);
  const assertedAccount = hasAssertion ? await verifyAccountAssertion(request, env.ACCOUNT_ASSERTION_SECRET) : null;
  if (hasAssertion && !assertedAccount) return json({ error: 'invalid account assertion' }, 401);

  const accountPairRoute = url.pathname === '/v1/pair/claim' || url.pathname === '/v1/pair/poll';
  const ownerRoute = url.pathname.startsWith('/v1/owner/');
  const sessionRoute = accountPairRoute || ownerRoute;
  // A direct local relay preview may omit the landing's shared secret; keep legacy code pairing
  // usable there only. Production has the secret and workers.dev is disabled, so this is never an
  // account-selection fallback on the public service.
  const localLegacyPairing = !env.ACCOUNT_ASSERTION_SECRET && accountPairRoute;
  if (sessionRoute && !assertedAccount && !localLegacyPairing) return json({ error: 'not authenticated' }, 401);

  const device = url.searchParams.get('device');
  if (device) {
    const deviceAccount = device === 'enrolling' ? legacyAccount : (await accountIdFromDeviceId(device, env.DEVICE_ROUTE_SECRET, legacyAccount)) ?? legacyAccount;
    if (assertedAccount && assertedAccount !== deviceAccount) return json({ error: 'account mismatch' }, 403);
    if (deviceAccount !== legacyAccount && !hasDeviceRouteSecret(env.DEVICE_ROUTE_SECRET)) return json({ error: 'account routing unavailable' }, 503);
    return { accountId: deviceAccount, authenticated: !!assertedAccount || localLegacyPairing };
  }
  const accountId = assertedAccount ?? legacyAccount;
  if (accountId !== legacyAccount && !hasDeviceRouteSecret(env.DEVICE_ROUTE_SECRET)) return json({ error: 'account routing unavailable' }, 503);
  return { accountId, authenticated: !!assertedAccount || localLegacyPairing };
}

/** Private landing binding only. The Hub reads its own authoritative storage, not a
 * cached device list or a callback made inside the admission transaction. */
export class ComputeHostRegistry extends WorkerEntrypoint<Env> {
  async lookup(account: string, device: string) {
    if (this.env.BOT_COMPUTE_ENABLED !== '1' || typeof account !== 'string' || typeof device !== 'string' ||
        !isAccountId(account) || isLegacyAccountId(account) || computeAccountHint(device) !== account ||
        await accountIdFromDeviceId(device, this.env.DEVICE_ROUTE_SECRET) !== account) return null;
    const hub = this.env.HUB.get(this.env.HUB.idFromName(account));
    const response = await hub.fetch('https://hub/__internal/compute/lookup', {
      method: 'POST', headers: { [INTERNAL_ACCOUNT_ID_HEADER]: account }, body: device,
    });
    return response.ok ? response.json<{ generation: string; x: string; y: string } | null>() : null;
  }
}

export default {
  fetch: async (request: Request, env: Env): Promise<Response> => {
    const url = new URL(request.url);
    const legacy = legacyAppRedirect(url);
    if (legacy) return legacy;
    if (!url.pathname.startsWith('/v1/')) return json({ error: 'not found' }, 404);
    // This RPC is reachable only through the directory's DO binding, never through public /v1.
    if (url.pathname.startsWith('/__internal') || url.pathname.startsWith('/v1/__internal')) return controlJson({ error: 'not found' }, 404);
    // Deliberately before routeAccount: browser cookies/assertions/device tokens confer ZERO
    // controller authority. Forward only a fresh allowlist of headers, never public internals.
    if (url.pathname === CONTROL_PATH) {
      if (env.CONTROL_MCP_ENABLED !== '1') return controlJson({ error: 'not found' }, 404);
      if (request.method !== 'POST' || url.search) return controlJson({ error: 'invalid_request' }, 400);
      const limited = await edgeLimited(request, env);
      if (limited) return limited;
      try {
        const body = await readControlBytes(request);
        const assertion = await verifyControllerAssertion(request, body, env.ACCOUNT_ASSERTION_SECRET);
        if (!assertion) return controlJson({ error: 'invalid_controller_assertion' }, 401);
        const headers = new Headers({
          [INTERNAL_ACCOUNT_ID_HEADER]: assertion.principal.accountId,
          [CONTROLLER_ASSERTION_HEADER]: request.headers.get(CONTROLLER_ASSERTION_HEADER)!
        });
        for (const name of ['accept', 'content-type', 'mcp-protocol-version']) {
          const value = request.headers.get(name);
          if (value) headers.set(name, value);
        }
        const namespace = env.HUB.get(env.HUB.idFromName(assertion.principal.accountId));
        return await namespace.fetch(new Request(`https://hub${CONTROL_INTERNAL_PATH}`, { method: 'POST', headers, body, signal: request.signal }));
      } catch (error) { return controlHttpError(error); }
    }
    if (url.pathname.startsWith('/v1/compute/')) {
      if (env.BOT_COMPUTE_ENABLED !== '1' || !env.COMPUTE_LEASES) return json({ error: 'not found' }, 404);
      if (request.method !== 'GET' || url.search || request.headers.get('upgrade')?.toLowerCase() !== 'websocket' ||
          request.headers.get('origin') || request.headers.get('x-vocs-compute') !== '1' ||
          !/^\/v1\/compute\/[\w.-]{1,128}\/[\w.-]{1,128}$/.test(url.pathname) ||
          !/^Bearer [\w-]{43}$/.test(request.headers.get('authorization') ?? '')) return json({ error: 'invalid' }, 400);
      const key = request.headers.get('cf-connecting-ip') ?? 'unknown';
      if (env.ADDRESS_LIMIT && !(await env.ADDRESS_LIMIT.limit({ key })).success) return json({ error: 'rate limited' }, 429);
      const account = await verifyAccountAssertion(request, env.ACCOUNT_ASSERTION_SECRET);
      const [, , , device, target] = url.pathname.split('/');
      if (!account || !device || !target || isLegacyAccountId(account) || computeRouteAccount(device, target) !== account ||
          !hasDeviceRouteSecret(env.DEVICE_ROUTE_SECRET) || await accountIdFromDeviceId(device, env.DEVICE_ROUTE_SECRET) !== account ||
          await accountIdFromDeviceId(target, env.DEVICE_ROUTE_SECRET) !== account) return json({ error: 'not authenticated' }, 401);
      const authorization = request.headers.get('authorization');
      const assertion = request.headers.get(ACCOUNT_ASSERTION_HEADER);
      if (!authorization || !assertion) return json({ error: 'not authenticated' }, 401);
      const headers = new Headers({ upgrade: 'websocket', authorization,
        [ACCOUNT_ASSERTION_HEADER]: assertion, [INTERNAL_ACCOUNT_ID_HEADER]: account });
      for (const field of ['x-vocs-compute', 'x-vocs-compute-binding', 'x-vocs-compute-lease', 'x-vocs-compute-until']) {
        const value = request.headers.get(field);
        if (!value) return json({ error: 'not authenticated' }, 401);
        headers.set(field, value);
      }
      return env.HUB.get(env.HUB.idFromName(account)).fetch(new Request(request.url, { headers }));
    }
    const stripInternal = (source: Request, accountId?: string, authenticated = false): Request => {
      const headers = new Headers(source.headers);
      headers.delete(ACCOUNT_ASSERTION_HEADER);
      headers.delete(CONTROLLER_ASSERTION_HEADER);
      for (const name of [...headers.keys()]) if (name.startsWith('x-vocs-internal-')) headers.delete(name);
      if (accountId) headers.set(INTERNAL_ACCOUNT_ID_HEADER, accountId);
      if (authenticated) headers.set(INTERNAL_ACCOUNT_AUTH_HEADER, '1');
      return new Request(source, { headers });
    };
    // Rate limit, body budget and credential shape before account routing, body reads or any
    // Durable Object: a route that will need authentication has not had it yet.
    const admitted = await admit(request, env);
    if (admitted instanceof Response) return admitted;
    if (url.pathname === '/v1/enroll/redeem') {
      const request_ = stripInternal(request);
      return forwardAdmitted(request_, admitted, () => env.ENROLLMENTS.get(env.ENROLLMENTS.idFromName(DIRECTORY_NAME)));
    }
    const selected = await routeAccount(request, env);
    if (selected instanceof Response) {
      await request.body?.cancel().catch(() => undefined);
      return selected;
    }
    const routed = stripInternal(request, selected.accountId, selected.authenticated);
    const namespace = env.HUB.get(env.HUB.idFromName(selected.accountId));
    return forwardAdmitted(routed, admitted, () => namespace);
  }
} as ExportedHandler<Env>;
