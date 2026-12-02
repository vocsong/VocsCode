import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { DeviceRecord, RelayStorage, RelayStore } from '../relay/src/core';
import { HubRouter, type HubSocket, type SocketRegistry } from '../relay/src/hub';
import { BROADCAST_TAG } from '../relay/src/routes';
import { memoryVault, RelayClient } from '../relay/src/web-client';
import { HostSessionBridge } from '../src/main/remote/host-session-bridge';
import { generateIdentity, publicOf, sealFrame } from '../src/shared/crypto';
import { ACCOUNT, memStore } from './fake-relay';

const hostId = 'desktop';
const browserId = 'browser';
const relayUrl = 'https://relay.invalid';
const pushChannel = 'push:settingsChanged';
const bounds = { numRuns: 64, seed: process.env.CI ? 20261201 : undefined };

type Wire = { t: string; from: string; seq: number; payload: unknown };
const parse = (raw: string) => JSON.parse(raw) as Wire;

const deviceKey = `device:${ACCOUNT}:${browserId}`;
const queueKey = `q:${browserId}`;
const drainPoints = ['first device read', 'queue read', 'queue delete', 'transaction commit', 'final device read'] as const;
type DrainPoint = typeof drainPoints[number];

/** Run host events while the selected storage operation is still awaited by the router. */
function duringDrain(store: RelayStore, run: (point: DrainPoint) => Promise<void>) {
  const { get, transaction } = store;
  let reads = 0;
  const read = vi.spyOn(store, 'get').mockImplementation(async <T,>(key: string) => {
    const value = await get<T>(key);
    if (key === deviceKey && ++reads <= 2) await run(reads === 1 ? 'first device read' : 'final device read');
    return value;
  });
  const claim = vi.spyOn(store, 'transaction').mockImplementationOnce(async <T,>(work: (tx: RelayStorage) => Promise<T>) => {
    const result = await transaction((tx) => work({
      ...tx,
      get: async <V,>(key: string) => {
        const value = await tx.get<V>(key);
        if (key === queueKey) await run('queue read');
        return value;
      },
      delete: async (key) => {
        await tx.delete(key);
        if (key === queueKey) await run('queue delete');
      }
    }));
    await run('transaction commit');
    return result;
  });
  return () => { read.mockRestore(); claim.mockRestore(); };
}

async function relayBoundary(browserPub: DeviceRecord['pub']) {
  const store = memStore();
  const device: DeviceRecord = {
    deviceId: browserId, kind: 'web', name: browserId, platform: 'test', pub: browserPub,
    tokenHash: 'fixture', hostDeviceId: hostId, createdAt: 0, lastSeen: 0
  };
  await store.put(deviceKey, device);
  const meta = new Map<HubSocket, { tags: string[]; attachment: unknown }>();
  const sockets: SocketRegistry<HubSocket> = {
    byTag: (tag) => [...meta.keys()].filter((ws) => meta.get(ws)?.tags.includes(tag)),
    tags: (ws) => meta.get(ws)?.tags ?? [],
    attachment: (ws) => meta.get(ws)?.attachment,
    attach: (ws, attachment) => {
      const state = meta.get(ws);
      if (state) state.attachment = attachment;
    },
    isOpen: (ws) => meta.has(ws)
  };
  const hub = new HubRouter({ store, sockets, accountId: ACCOUNT, now: () => 0 });
  return {
    hub, store,
    register: (ws: HubSocket, role: 'host' | 'client', id: string) => {
      meta.set(ws, { tags: [`${role}:${id}`, BROADCAST_TAG[role]], attachment: null });
    },
    unregister: (ws: HubSocket) => meta.delete(ws)
  };
}

async function browserBoundary() {
  const [hostIdentity, identity] = await Promise.all([generateIdentity(), generateIdentity()]);
  const browserPub = publicOf(identity);
  const { hub, register, unregister } = await relayBoundary(browserPub);
  const transit: string[] = [];
  const routeTasks: Promise<void>[] = [];
  let deliver!: (wire: string) => void;
  let close!: () => void;
  const host = new HostSessionBridge({
    getCreds: () => ({ identity: hostIdentity, relayUrl, clients: { [browserId]: browserPub } }),
    getSocket: () => hostSocket,
    registry: () => { throw new Error('unexpected invoke'); },
    push: () => undefined,
    log: () => undefined
  });
  const hostPeer: HubSocket = {
    send(raw) {
      const msg = parse(raw);
      if (msg.t === 'hs') host.enqueue(msg.from, hostSocket, () => host.onHandshake(msg.from, msg.payload));
    },
    close: () => undefined
  };
  const hostSocket = {
    readyState: WebSocket.OPEN,
    send: (raw: string) => { routeTasks.push(hub.message(hostPeer, raw)); }
  } as unknown as WebSocket;
  register(hostPeer, 'host', hostId);
  const browser = new RelayClient({
    vault: memoryVault({ pairings: [{ relayBase: relayUrl, webToken: 'fixture', webDeviceId: browserId, hostDeviceId: hostId, hostPub: publicOf(hostIdentity), identity }] }),
    fetchImpl: async (input) => {
      switch (new URL(String(input)).pathname) {
        case '/v1/token/challenge': return Response.json({ challenge: 'fixture' });
        case '/v1/token': return Response.json({ accessToken: 'fixture', expiresAt: Number.MAX_SAFE_INTEGER });
        case '/v1/ws/ticket': return Response.json({ ticket: 'x'.repeat(43) });
        default: throw new Error('unexpected fetch');
      }
    },
    wsFactory: (_url, onMessage, onClose) => {
      deliver = onMessage;
      const peer: HubSocket = {
        send(raw) {
          if (parse(raw).t === 'd') transit.push(raw);
          else onMessage(raw);
        },
        close() { unregister(peer); onClose(); }
      };
      register(peer, 'client', browserId);
      const opened = hub.clientOpened(peer, browserId);
      close = () => peer.close(1000, 'test complete');
      return { send: (raw) => { routeTasks.push(opened.then(() => hub.message(peer, raw))); }, close };
    }
  });
  await browser.restore();
  await browser.connect();
  return {
    browser, transit, close,
    deliver: (wire: string) => deliver(wire),
    async publish(ids: number[]) {
      const outcomes = await Promise.all(ids.map((id) => host.sendTo(browserId, { type: 'push', channel: pushChannel, payload: id })));
      await Promise.all(routeTasks.splice(0));
      expect(outcomes).toEqual(ids.map(() => 'sent'));
    }
  };
}

describe('L3: e2e frame delivery', () => {
  it('accepts a strictly increasing subsequence of sealed browser pushes', async () => {
    const step = fc.constantFrom('publish pair', 'deliver oldest', 'deliver newest', 'duplicate oldest', 'drop oldest', 'repeat last delivery');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 24 }), async (steps) => {
        const { browser, transit, deliver, publish, close } = await browserBoundary();
        const pending: number[] = [];
        const accepted: number[] = [];
        const observed: unknown[] = [];
        let next = 0;
        let lastWire: string | undefined;
        browser.onPush((channel, payload) => {
          if (channel === pushChannel) observed.push(payload);
        });
        try {
          for (const [index, action] of steps.entries()) {
            if (action === 'publish pair') {
              const ids = [next++, next++];
              pending.push(...ids);
              await publish(ids);
            } else if (action === 'repeat last delivery') {
              if (lastWire !== undefined) deliver(lastWire);
            } else if (pending.length) {
              const position = action === 'deliver newest' ? pending.length - 1 : 0;
              const [id] = pending.splice(position, 1);
              const [raw] = transit.splice(position, 1);
              expect(parse(raw).seq).toBe(id);
              if (action !== 'drop oldest') {
                lastWire = raw;
                deliver(raw);
                if (action === 'duplicate oldest') deliver(raw); // same event turn, before either decrypt finishes
                if (id > (accepted.at(-1) ?? -1)) accepted.push(id);
              }
            }
            // Drain only for synchronization; the model never reads the receive watermark.
            await browser['session']?.incoming;
            expect(transit.map((raw) => parse(raw).seq), `in transit after step ${index}: ${action}`).toEqual(pending);
            expect(observed, `accepted after step ${index}: ${action}`).toEqual(accepted);
          }
        } finally {
          close();
          vi.clearAllTimers();
        }
      }), {
        ...bounds,
        examples: [[['publish pair', 'deliver newest', 'duplicate oldest', 'publish pair', 'duplicate oldest', 'repeat last delivery', 'drop oldest']]]
      });
    } finally {
      vi.useRealTimers();
    }
  }, 15_000);

  it('delivers an offline frame before a live frame on reconnect', async () => {
    const identity = await generateIdentity();
    const { hub, register } = await relayBoundary(publicOf(identity));
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 128 }, false, ['encrypt', 'decrypt']);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const wire = (seq: number) => sealFrame(key, salt, seq, { seq }).then((payload) =>
      JSON.stringify({ t: 'd', to: browserId, seq, payload }));
    const [offline, live] = await Promise.all([wire(0), wire(1)]);
    const host = { send: () => undefined, close: () => undefined };
    const delivered: Wire[] = [];
    const browser = { send: (raw: string) => { delivered.push(parse(raw)); }, close: () => undefined };
    register(host, 'host', hostId);
    await hub.message(host, offline);
    register(browser, 'client', browserId);
    await Promise.all([hub.clientOpened(browser, browserId), hub.message(host, live)]);
    expect(delivered.map(({ seq }) => seq)).toEqual([0, 1]);
  });

  it('withholds offline and buffered live frames if the device is revoked during drain', async () => {
    const { hub, register, store } = await relayBoundary(publicOf(await generateIdentity()));
    const host = { send: () => undefined, close: () => undefined };
    const browser = { send: vi.fn(), close: vi.fn() };
    const wire = (seq: number) => JSON.stringify({ t: 'd', to: browserId, seq, payload: { salt: 's', seq, ct: 'AAAA' } });
    register(host, 'host', hostId);
    await hub.message(host, wire(0));
    const transaction = store.transaction;
    vi.spyOn(store, 'transaction').mockImplementation(async (work) => {
      const batch = await transaction(work);
      await hub.message(host, wire(2));
      await store.delete(`device:${ACCOUNT}:${browserId}`);
      return batch;
    });
    register(browser, 'client', browserId);
    await Promise.all([hub.clientOpened(browser, browserId), hub.message(host, wire(1))]);
    expect(browser.send).not.toHaveBeenCalled();
    expect(browser.close).toHaveBeenCalledWith(1008, 'device revoked');
  });

  it.each(['queue delete', 'final device read'] as const)('recovers the queue on reconnect after a failed %s', async (failure) => {
    const { hub, register, unregister, store } = await relayBoundary(publicOf(await generateIdentity()));
    const host = { send: vi.fn(), close: vi.fn() };
    const failed = { send: vi.fn(), close: vi.fn(() => { unregister(failed); }) };
    const delivered: number[] = [];
    const browser = { send: (raw: string) => { delivered.push(parse(raw).seq); }, close: vi.fn() };
    const wire = (seq: number) => JSON.stringify({ t: 'd', to: browserId, seq, payload: { salt: 's', seq, ct: 'AAAA' } });
    register(host, 'host', hostId);
    await hub.message(host, wire(0));
    const restore = duringDrain(store, async (point) => {
      if (point === 'queue read') await hub.message(host, wire(1));
      if (point === failure) {
        if (point === 'final device read') {
          // The peer disconnects and a new offline write lands after the claim commits.
          unregister(failed);
          await hub.message(host, wire(2));
        }
        throw new Error('injected storage failure');
      }
    });
    register(failed, 'client', browserId);
    try {
      await expect(hub.clientOpened(failed, browserId)).rejects.toThrow('injected storage failure');
    } finally {
      restore();
    }
    expect(failed.close).toHaveBeenCalledWith(1011, 'queue drain failed');
    expect(failed.send).not.toHaveBeenCalled();
    register(browser, 'client', browserId);
    await hub.clientOpened(browser, browserId);
    expect(delivered).toEqual(failure === 'final device read' ? [0, 1, 2] : [0, 1]);
  });

  it('claims an offline batch only once across concurrent upgrades', async () => {
    const { hub, register } = await relayBoundary(publicOf(await generateIdentity()));
    const host = { send: vi.fn(), close: vi.fn() };
    const first = { send: vi.fn(), close: vi.fn() };
    const second = { send: vi.fn(), close: vi.fn() };
    register(host, 'host', hostId);
    await hub.message(host, JSON.stringify({ t: 'd', to: browserId, seq: 0, payload: { salt: 's', seq: 0, ct: 'AAAA' } }));
    register(first, 'client', browserId);
    register(second, 'client', browserId);
    await Promise.all([hub.clientOpened(first, browserId), hub.clientOpened(second, browserId)]);
    expect([...first.send.mock.calls, ...second.send.mock.calls].map(([raw]) => parse(raw).seq)).toEqual([0]);
  });

  it('forwards all live frames during the drain, including frames above the offline byte cap', async () => {
    const { hub, register, store } = await relayBoundary(publicOf(await generateIdentity()));
    const host = { send: vi.fn(), close: vi.fn() };
    const delivered: Wire[] = [];
    const browser = { send: (raw: string) => { delivered.push(parse(raw)); }, close: vi.fn() };
    const live = Array.from({ length: 66 }, (_, i) => ({ salt: 's', seq: i + 1, ct: i === 0 ? 'A'.repeat(600 * 1024) : 'AAAA' }));
    const wire = (payload: typeof live[number]) => JSON.stringify({ t: 'd', to: browserId, seq: payload.seq, payload });
    register(host, 'host', hostId);
    await hub.message(host, wire({ salt: 's', seq: 0, ct: 'AAAA' }));
    const restore = duringDrain(store, async (point) => {
      if (point === 'final device read') for (const payload of live) await hub.message(host, wire(payload));
    });
    register(browser, 'client', browserId);
    try {
      await hub.clientOpened(browser, browserId);
    } finally {
      restore();
    }
    expect(delivered.map(({ seq }) => seq)).toEqual([0, ...live.map(({ seq }) => seq)]);
    expect(delivered.slice(1).map(({ payload }) => payload)).toEqual(live);
  });

  it('drains the offline queue before forwarding newer live frames', async () => {
    const step = fc.oneof(
      fc.constantFrom('send', 'close', 'open'),
      fc.subarray([...drainPoints], { minLength: 1 }).map((points) => ({ points }))
    );
    const identity = await generateIdentity();
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 128 }, false, ['encrypt']);
    await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 24 }), async (steps) => {
      const { hub, register, unregister, store } = await relayBoundary(publicOf(identity));
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const host = { send: () => undefined, close: () => undefined };
      const delivered: number[] = [];
      const browser = { send: (raw: string) => { delivered.push(parse(raw).seq); }, close: () => unregister(browser) };
      register(host, 'host', hostId);
      const queued: number[] = [];
      const expected: number[] = [];
      let online = false;
      let next = 0;
      const wire = async (seq: number) => JSON.stringify({ t: 'd', to: browserId, seq, payload: await sealFrame(key, salt, seq, { seq }) });
      for (const [index, action] of steps.entries()) {
        if (action === 'send') {
          const seq = next++;
          await hub.message(host, await wire(seq));
          (online ? expected : queued).push(seq);
        } else if (action === 'close' && online) {
          hub.closed(browser);
          unregister(browser);
          online = false;
        } else if ((action === 'open' || typeof action === 'object') && !online) {
          // Observe the socket before decryption: reconnect negotiates a new E2E key.
          // Pre-seal sends so the storage boundary, not encryption timing, sets their order.
          const points = typeof action === 'object' ? action.points : [];
          const live = await Promise.all(points.filter((point) => point !== 'queue delete' || queued.length > 0).map(async (point) => {
            const seq = next++;
            return { point, seq, raw: await wire(seq) };
          }));
          const restore = duringDrain(store, async (point) => {
            const frame = live.find((f) => f.point === point);
            if (frame) await hub.message(host, frame.raw);
          });
          register(browser, 'client', browserId);
          try {
            await hub.clientOpened(browser, browserId);
          } finally {
            restore();
          }
          expected.push(...queued.splice(0), ...live.map(({ seq }) => seq));
          online = true;
        }
        expect(delivered, `at browser socket after step ${index}: ${JSON.stringify(action)}`).toEqual(expected);
      }
    }), {
      ...bounds,
      examples: [
        [['send', { points: ['final device read'] }]],
        [['send', 'send', 'open', 'send', 'close', 'send', { points: [...drainPoints] }]]
      ]
    });
  }, 15_000);
});
