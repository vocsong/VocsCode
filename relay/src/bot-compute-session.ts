import { binaryFrame, bufferLimit, type ComputeWire } from '../../src/shared/bot-compute-wire';
import { ACCOUNT_ASSERTION_HEADER, isLegacyAccountId, verifyAccountAssertion } from './account';
import { bridgeCompute } from './bot-compute';
import { deviceKey, hashToken, verifyAccessToken, type DeviceRecord } from './devices';
import type { RelayStore } from './storage';
import { computeRouteAccount } from '../../src/shared/compute-host-id';
import { computeBinding, enrollment, opaque, type ComputeLeases } from './compute-registry';

const skew = 2000;
function deadline(request: Request) {
  const raw = request.headers.get('x-vocs-compute-until') ?? '';
  const until = Number(raw);
  if (!/^\d{13}$/.test(raw) || until > Date.now() + 60000 || until <= Date.now() + skew) throw Error('Invalid lease deadline');
  return until - skew;
}

interface Context {
  store: RelayStore;
  accountId: string; // pinned Hub tenant
  secret: string;
  leases: ComputeLeases;
}
interface Leg {
  request: Request;
  deviceId: string;
  target: string;
  token: string;
  wire: ComputeWire;
  /** Server-owned registration for this exact live socket, not a frame field. */
  optedIn(): boolean;
}

export function computePath(device: string, target: string) {
  return `/v1/compute/${device}/${target}`;
}

/** Trusted landing forwards a signed account assertion on each dedicated upgrade. Neither
 * a client account label nor the Hub's routing hint suffices. */
export function computeIngress(context: Context) {
  const join = computeRendezvous(context);
  return async (request: Request, wire: ComputeWire, optedIn: () => boolean) => {
    const url = new URL(request.url);
    const path = /^\/v1\/compute\/([^/]{1,384})\/([^/]{1,384})$/.exec(url.pathname);
    const token = /^Bearer ([A-Za-z0-9_-]{1,256})$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (path?.[1] && path[2] && !url.search && token && request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      try {
        return await join({ request, wire, optedIn, token, deviceId: path[1], target: path[2] });
      } catch { wire.close(); return false; }
    }
    wire.close();
    return false;
  };
}

async function authenticate({ accountId, secret, store }: Context, leg: Leg, target: string) {
  const { request, deviceId, token } = leg;
  const lease = request.headers.get('x-vocs-compute-lease') ?? '';
  const binding = request.headers.get('x-vocs-compute-binding') ?? '';
  const until = deadline(request);
  if (computeRouteAccount(deviceId, target) !== accountId || !opaque.test(lease) || !opaque.test(binding) ||
      request.headers.get('x-vocs-compute') !== '1' || request.method !== 'GET' || leg.target !== target || deviceId === target || !leg.optedIn() ||
      new URL(request.url).pathname !== computePath(deviceId, target) || isLegacyAccountId(accountId) ||
      await verifyAccountAssertion(request, secret) !== accountId) throw new Error('Invalid compute route');
  const device = await verifyAccessToken(store, { accountId, deviceId, token }, Date.now());
  const hash = await hashToken(token);
  const grant = device.access?.find(item => item.hash === hash);
  if (device.kind !== 'host' || device.deviceId !== deviceId || !grant) throw new Error('Invalid compute desktop');
  const entry = enrollment(device, deviceId);
  if (!entry || binding !== await computeBinding(accountId, deviceId, entry)) throw Error('Enrollment changed');
  const assertionExpiry = Number(request.headers.get(ACCOUNT_ASSERTION_HEADER)?.split('.')[1]);
  const expires = Math.min(grant.expiresAt - skew, assertionExpiry - skew, until);
  if (!Number.isSafeInteger(expires) || expires <= Date.now()) throw Error('Expired admission');
  return { deviceId, hash, expires, entry, binding, lease, bearerUntil: grant.expiresAt - skew, path: computePath(deviceId, target) };
}

/** One instance per pinned Hub. Match reciprocal dedicated upgrades, never general host sockets.
 * Reject collisions rather than replacing another exchange. No data flows while awaiting a peer. */
export function computeRendezvous(context: Context) {
  const waiting = new Map<string, { leg: Leg; finish: (ok: boolean) => void }>();
  return async (leg: Leg): Promise<boolean> => {
    try {
      const admission = await authenticate(context, leg, leg.target);
      const key = JSON.stringify([leg.deviceId, leg.target]);
      const reverse = JSON.stringify([leg.target, leg.deviceId]);
      for (const [id, stale] of waiting) {
        if (!stale.leg.optedIn()) { waiting.delete(id); stale.finish(false); }
      }
      const pending = waiting.get(reverse);
      if (pending) {
        waiting.delete(reverse);
        const ok = await routeCompute(context, pending.leg, leg);
        pending.finish(ok);
        return ok;
      }
      if (waiting.has(key) || waiting.size >= 32) { leg.wire.close(); return false; }
      return await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => {
          if (waiting.get(key)?.leg !== leg) return;
          waiting.delete(key);
          leg.wire.close();
          resolve(false);
        }, Math.min(10_000, admission.expires - Date.now()));
        waiting.set(key, { leg, finish(ok) { clearTimeout(timer); resolve(ok); } });
      });
    } catch {
      leg.wire.close();
      return false;
    }
  };
}

/** One dedicated exchange. The earliest authenticated expiry closes both legs, including
 * while idle. Never queue offline data. */
export async function routeCompute(context: Context, left: Leg, right: Leg): Promise<boolean> {
  const { accountId, store } = context;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let refresh: ReturnType<typeof setTimeout> | undefined;
  let finish!: (value: false) => void;
  const ended = new Promise<false>(resolve => { finish = resolve; });
  function stop() {
    if (closed) return;
    finish(false);
    if (refresh !== undefined) clearTimeout(refresh);
    closed = true;
    if (timer !== undefined) clearTimeout(timer);
    try { left.wire.close(); } finally { right.wire.close(); }
  }
  try {
    let expires = Math.min(deadline(left.request), deadline(right.request));
    timer = setTimeout(stop, expires - Date.now());
    const sessions = await Promise.race([ended, Promise.all([authenticate(context, left, right.deviceId), authenticate(context, right, left.deviceId)])]);
    if (!sessions) return false;
    expires = Math.min(...sessions.map(session => session.expires));
    clearTimeout(timer);
    timer = setTimeout(stop, expires - Date.now());
    const active = () => !closed && Date.now() < expires && left.optedIn() && right.optedIn();
    const authorized = () => store.transaction(async tx => {
      for (const { deviceId, hash, entry } of sessions) {
        const record = await tx.get<DeviceRecord>(deviceKey(accountId, deviceId));
        const current = enrollment(record, deviceId);
        if (!record || !current || current.generation !== entry.generation || current.x !== entry.x || current.y !== entry.y ||
            !record.access?.some(item => item.hash === hash && item.expiresAt > Date.now())) return false;
      }
      return true;
    });
    // Never hold a Hub transaction across a callback to landing (which looks up this Hub).
    // The previous absolute cutoff stays armed until BOTH renewals and the local read finish.
    const renew = async (): Promise<boolean> => {
      if (!active()) return false;
      const started = Date.now();
      const limits = await Promise.all(sessions.map(async session => {
        const result = await context.leases.renew(session.path, session.lease);
        if (!result || result.account !== accountId || result.binding !== session.binding || !Number.isSafeInteger(result.until)) throw Error('Lease refused');
        return Math.min(session.bearerUntil, Math.min(started + 60000, result.until) - skew);
      }));
      if (!active() || !await authorized() || !active()) return false;
      const next = Math.min(...limits);
      if (next <= Date.now()) return false;
      expires = next;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(stop, expires - Date.now());
      const remaining = expires - Date.now();
      if (remaining > 1000) refresh = setTimeout(() => {
        void renew().then(ok => { if (!ok) stop(); }).catch(stop);
      }, remaining / 2);
      return true;
    };
    if (!await Promise.race([renew(), ended]) || !active()) { stop(); return false; }
    function bind({ wire }: Leg, deviceId: string) {
      let tail = Promise.resolve();
      let queued = 0;
      let count = 0;
      return {
        get bufferedAmount() { return wire.bufferedAmount; },
        send: (bytes: Uint8Array) => wire.send(bytes),
        close: stop,
        current: () => active() ? { accountId, deviceId, kind: 'host', optedIn: true } : null,
        listen(receive: (data: unknown) => void) {
          wire.listen(data => {
            const bytes = binaryFrame(data);
            if (closed || !bytes || queued + bytes.length > bufferLimit || count >= 256) return stop();
            const copy = Uint8Array.from(bytes);
            queued += copy.length;
            count++;
            tail = tail.then(async () => {
              if (!active() || !await authorized() || !active()) return stop();
              queued -= copy.length;
              count--;
              receive(copy);
            }).catch(stop);
          }, stop);
        },
      };
    }
    return bridgeCompute(bind(left, sessions[0].deviceId), bind(right, sessions[1].deviceId)) && !closed;
  } catch {
    stop();
    return false;
  }
}
