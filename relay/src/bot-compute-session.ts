import { binaryFrame, bufferLimit, type ComputeWire } from '../../src/shared/bot-compute-wire';
import { isLegacyAccountId, verifyAccountAssertion } from './account';
import { bridgeCompute } from './bot-compute';
import { deviceKey, hashToken, verifyAccessToken, type DeviceRecord } from './devices';
import type { RelayStore } from './storage';

interface Context {
  store: RelayStore;
  accountId: string; // pinned Hub tenant
  secret: string;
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
  return `/v1/compute/${encodeURIComponent(device)}/${encodeURIComponent(target)}`;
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
        return await join({ request, wire, optedIn, token, deviceId: decodeURIComponent(path[1]), target: decodeURIComponent(path[2]) });
      } catch { /* malformed path or disconnected socket */ }
    }
    wire.close();
    return false;
  };
}

async function authenticate({ accountId, secret, store }: Context, leg: Leg, target: string) {
  const { request, deviceId, token } = leg;
  if (request.method !== 'GET' || leg.target !== target || deviceId === target || !leg.optedIn() ||
      new URL(request.url).pathname !== computePath(deviceId, target) || isLegacyAccountId(accountId) ||
      await verifyAccountAssertion(request, secret) !== accountId) throw new Error('Invalid compute route');
  const device = await verifyAccessToken(store, { accountId, deviceId, token }, Date.now());
  const hash = await hashToken(token);
  const grant = device.access?.find(item => item.hash === hash);
  if (device.kind !== 'host' || device.deviceId !== deviceId || !grant) throw new Error('Invalid compute desktop');
  return { deviceId, hash, expires: grant.expiresAt };
}

/** One instance per pinned Hub. Match reciprocal dedicated upgrades, never general host sockets.
 * Reject collisions rather than replacing another exchange. No data flows while awaiting a peer. */
export function computeRendezvous(context: Context) {
  const waiting = new Map<string, { leg: Leg; finish: (ok: boolean) => void }>();
  return async (leg: Leg): Promise<boolean> => {
    try {
      await authenticate(context, leg, leg.target);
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
        }, 10_000);
        waiting.set(key, { leg, finish(ok) { clearTimeout(timer); resolve(ok); } });
      });
    } catch {
      leg.wire.close();
      return false;
    }
  };
}

/** One dedicated exchange. No worker route is registered here. Account assertions authenticate
 * the upgrade; the two short-lived device grants bound its lifetime. Never queue offline data. */
export async function routeCompute(context: Context, left: Leg, right: Leg): Promise<boolean> {
  const { accountId, store } = context;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stop() {
    if (closed) return;
    closed = true;
    if (timer !== undefined) clearTimeout(timer);
    try { left.wire.close(); } finally { right.wire.close(); }
  }
  try {
    const sessions = await Promise.all([authenticate(context, left, right.deviceId), authenticate(context, right, left.deviceId)]);
    const expires = Math.min(...sessions.map(session => session.expires));
    const active = () => !closed && Date.now() < expires && left.optedIn() && right.optedIn();
    const authorized = () => store.transaction(async tx => {
      for (const { deviceId, hash } of sessions) {
        const record = await tx.get<DeviceRecord>(deviceKey(accountId, deviceId));
        if (record?.kind !== 'host' || record.deviceId !== deviceId ||
            !record.access?.some(item => item.hash === hash && item.expiresAt > Date.now())) return false;
      }
      return true;
    });
    if (!await authorized() || !active()) { stop(); return false; }
    timer = setTimeout(stop, expires - Date.now());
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
