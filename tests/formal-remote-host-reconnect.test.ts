import fc from 'fast-check';
import { afterEach, expect, it, vi } from 'vitest';
import { RemoteHost } from '../src/main/remote/host';
import { RelayClient } from '../src/main/remote/relay-client';
import { generateIdentity } from '../src/shared/crypto';

interface TestSocket {
  readyState: number;
  open(): void;
  finishClose(): void;
}

const wire = vi.hoisted(() => ({
  sockets: [] as TestSocket[], peak: 0,
  CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3,
}));

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  class MockSocket extends EventEmitter implements TestSocket {
    static readonly CONNECTING = wire.CONNECTING;
    static readonly OPEN = wire.OPEN;
    readyState = wire.CONNECTING;

    constructor() {
      super();
      wire.sockets.push(this);
      wire.peak = Math.max(wire.peak, wire.sockets.filter((socket) => socket.readyState <= wire.OPEN).length);
    }

    open(): void {
      this.readyState = wire.OPEN;
      this.emit('open');
    }

    close(): void {
      if (this.readyState < wire.CLOSING) this.readyState = wire.CLOSING;
    }

    finishClose(): void {
      this.readyState = wire.CLOSED;
      this.emit('close', 1006);
    }
  }
  return { WebSocket: MockSocket };
});

const relayUrl = 'https://relay.example.test';
const seed = process.env.CI ? 20261201 : undefined;
const numRuns = 64;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('stays off when credentials finish loading after shutdown', async () => {
  wire.sockets.length = 0;
  const stored = JSON.stringify({ identity: await generateIdentity(), relayUrl, clients: {} });
  const read = Promise.withResolvers<string>();
  const reading = Promise.withResolvers<void>();
  const pushState = vi.fn();
  const host = new RemoteHost({
    registry: () => { throw new Error('no browser sessions in this test'); },
    secrets: {
      get: () => { reading.resolve(); return read.promise; },
      set: async () => undefined,
    },
    pushState,
    log: () => undefined,
    broadcast: () => undefined,
  });
  const enabling = host.enable(relayUrl, 'fixture-enrollment');
  await reading.promise;
  host.close();
  pushState.mockClear();
  read.resolve(stored);
  try {
    await enabling;
    expect(host.state().status).toBe('off');
    expect(wire.sockets).toHaveLength(0);
    expect(pushState).not.toHaveBeenCalled();
  } finally {
    host.close();
  }
});

it('L3: owns at most one relay socket and stays stopped until a new enable', async () => {
  const stored = JSON.stringify({ identity: await generateIdentity(), relayUrl, clients: {} });
  const step = fc.constantFrom('start enable', 'finish enable', 'open', 'drop', 'ack close', 'tick', 'disable', 'close');
  const fetch = vi.fn(() => { throw new Error('unenrolled host unexpectedly used relay REST'); });
  vi.stubGlobal('fetch', fetch);
  vi.useFakeTimers();

  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 24 }), async (steps) => {
    wire.sockets.length = 0;
    wire.peak = 0;
    fetch.mockClear();
    let pending: { done: Promise<void>; release: () => void } | undefined;
    let read = Promise.withResolvers<string>();
    let reading = Promise.withResolvers<void>();
    const host = new RemoteHost({
      registry: () => { throw new Error('no browser sessions in this model'); },
      secrets: {
        get: () => { reading.resolve(); return read.promise; },
        set: async () => undefined,
      },
      pushState: () => undefined,
      log: () => undefined,
      broadcast: () => undefined,
    });
    // User intent, independent of host status/generation: a shutdown cancels even a pending enable.
    let stoppedAt: number | undefined = 0;
    try {
      for (const [i, action] of steps.entries()) {
        const { sockets } = wire;
        const label = `after step ${i + 1}: ${action}`;
        if (action === 'start enable' && !pending) {
          stoppedAt = undefined;
          read = Promise.withResolvers<string>();
          reading = Promise.withResolvers<void>();
          const deferred = read;
          pending = { done: host.enable(relayUrl, 'fixture-enrollment'), release: () => deferred.resolve(stored) };
          await reading.promise;
        } else if (action === 'finish enable' && pending) {
          const before = sockets.length;
          pending.release();
          await pending.done;
          pending = undefined;
          if (stoppedAt === undefined) expect(sockets, label).toHaveLength(before + 1);
        } else if (action === 'open') {
          sockets.find((socket) => socket.readyState === wire.CONNECTING)?.open();
        } else if (action === 'drop') {
          sockets.find((socket) => socket.readyState <= wire.OPEN)?.finishClose();
        } else if (action === 'ack close') {
          sockets.find((socket) => socket.readyState === wire.CLOSING)?.finishClose();
        } else if (action === 'tick') {
          await vi.advanceTimersByTimeAsync(3_001);
        } else if (action === 'disable' || action === 'close') {
          stoppedAt = sockets.length;
          if (action === 'disable') await host.disable();
          else host.close();
        }
        expect(wire.peak, label).toBeLessThanOrEqual(1);
        expect(fetch, label).not.toHaveBeenCalled();
        if (stoppedAt !== undefined) {
          expect(sockets, `${label}: sockets constructed while stopped`).toHaveLength(stoppedAt);
          expect(sockets.filter((socket) => socket.readyState <= wire.OPEN), label).toHaveLength(0);
          expect(host.state().status, label).toBe('off');
        }
      }
    } finally {
      host.close();
      pending?.release();
      await pending?.done;
      host.close();
      vi.clearAllTimers();
    }
  }), {
    numRuns,
    seed,
    examples: [[[
      'start enable', 'finish enable', 'open', 'drop', 'tick', 'drop', 'disable', 'tick',
      'start enable', 'close', 'finish enable',
    ]]],
  });
}, 15_000);

it('L3: shares the initial token refresh and retries a 401 exactly once with a fresh token', async () => {
  const creds = { identity: await generateIdentity(), relayUrl, deviceId: 'fixture-host', deviceToken: 'fixture-refresh', clients: {} };
  const status = fc.constantFrom(200, 401, 503);
  const step = fc.tuple(status, status);
  const token = (generation: number) => `fixture-access-${generation}`;

  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 24 }), fc.integer({ min: 2, max: 5 }), async (steps, callers) => {
    let issued = 0;
    let replies: number[] = [];
    const observed: string[] = [];
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      switch (new URL(input).pathname) {
        case '/v1/token/challenge':
          observed.push('challenge');
          return Response.json({ challenge: 'fixture-challenge' });
        case '/v1/token':
          observed.push('issue');
          return Response.json({ accessToken: token(++issued), expiresAt: Date.now() + 3_600_000 });
        case '/v1/formal-check': {
          observed.push(new Headers(init.headers).get('authorization') ?? '(no authorization)');
          const next = replies.shift();
          if (next === undefined) throw new Error('more than two attempts');
          return new Response(null, { status: next });
        }
        default:
          throw new Error('unexpected relay route');
      }
    });
    const client = new RelayClient({ getCreds: () => creds, onCredentialRejected: async () => { throw new Error('refresh credential was not rejected'); } });
    const tokens = await Promise.all(Array.from({ length: callers }, () => client.accessToken()));
    expect(tokens).toEqual(Array.from({ length: callers }, () => token(1)));
    expect(observed).toEqual(['challenge', 'issue']);

    // Model token generations by REST outcomes, never by reading the client's token cache.
    let generation = 1;
    for (const [i, [first, second]] of steps.entries()) {
      replies = [first, second];
      observed.length = 0;
      const expected = [`Bearer ${token(generation)}`];
      if (first === 401) expected.push('challenge', 'issue', `Bearer ${token(++generation)}`);
      const response = await client.fetch('/v1/formal-check');
      expect(observed, `HTTP exchanges after step ${i + 1}`).toEqual(expected);
      expect(response.status, `response after step ${i + 1}`).toBe(first === 401 ? second : first);
    }
  }), {
    numRuns,
    seed,
    examples: [[[[200, 503], [401, 401], [401, 200]], 3]],
  });
}, 15_000);
