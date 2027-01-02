import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { computeRouteAccount } from '../shared/compute-host-id';
import { frameLimit, type ComputeWire } from '../shared/bot-compute-wire';
import type { ComputeEndpoint } from './bot-compute-direct-ports';
import { computeSocket } from './bot-compute-socket';
import { serveRelay } from './bot-compute-transport';
import type { RelayClient } from './remote/relay-client';

/** An explicitly enabled, main-owned route to one enrolled desktop. No remote-control
 * socket reuse, account selection, redirects, browser cookies or assertion signing here. */
export function computeConnection(relay: Pick<RelayClient, 'computeAccess'>, target: string, enabled: () => boolean,
  login: Pick<import('./bot-compute-login').ComputeLogin, 'headers'>,
  open = async (url: string, options: WebSocket.ClientOptions) => new WebSocket(url, options)) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const active = () => !signal.aborted && enabled();
  async function dial(): Promise<ComputeWire> {
    if (!active()) throw Error('Compute relay disabled');
    const { origin, deviceId, token, current } = await relay.computeAccess();
    const live = () => active() && current();
    if (!live() || origin !== 'https://code.vocs.io' || !computeRouteAccount(deviceId, target)) throw Error('Invalid compute route');
    const path = `/v1/compute/${deviceId}/${target}`;
    const headers = await login.headers(path);
    if (!live()) throw Error('Compute enrollment changed');
    const socket = await open(`wss://code.vocs.io${path}`, { headers: { ...headers, authorization: `Bearer ${token}`, 'x-vocs-compute': '1' },
      handshakeTimeout: 8000, followRedirects: false, perMessageDeflate: false, maxPayload: frameLimit });
    return new Promise((resolve, reject) => {
      const stop = () => socket.terminate();
      const timer = setTimeout(stop, 15_000);
      signal.addEventListener('abort', stop, { once: true });
      socket.on('error', stop);
      socket.once('close', () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        reject(Error('Compute relay admission unavailable'));
      });
      socket.once('message', (data, binary) => {
        if (binary || String(data) !== 'compute-ready-v1' || !live()) return stop();
        clearTimeout(timer);
        const wire = computeSocket(socket);
        resolve({ ...wire, get bufferedAmount() { return wire.bufferedAmount; },
          send(bytes) { if (!live()) return wire.close(); wire.send(bytes); },
          listen(receive, closed) { wire.listen(data => live() ? receive(data) : wire.close(), closed); },
        });
      });
      if (!live()) stop();
    });
  }
  /** Host stands by before a controller loses direct connectivity. Re-arm after every
   * exchange; an unavailable edge backs off rather than continually refreshing tokens. */
  async function listen(endpoint: ComputeEndpoint) {
    let backoff = 500;
    while (active() && endpoint.enabled()) {
      const start = Date.now();
      try {
        const wire = await dial();
        backoff = 500;
        try { await serveRelay(wire, endpoint, active); } finally { wire.close(); }
      } catch {
        if (signal.aborted) return;
        if (Date.now() - start >= 9500) backoff = 500;
        try { await delay(backoff, undefined, { signal }); }
        catch (error) { if (signal.aborted) return; throw error; }
        backoff = Math.min(30000, backoff * 2);
      }
    }
  }
  return { dial, listen, close: () => lifetime.abort() };
}
