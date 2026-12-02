import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import fc from 'fast-check';
import { afterEach, expect, it, vi } from 'vitest';
import { RemoteHost } from '../src/main/remote/host';
import { RemoteAudit } from '../src/main/remote/audit';
import type { HostCredentials } from '../src/main/remote/relay-client';
import { enrollTokenContext, generateIdentity, publicOf, sealToKey } from '../src/shared/crypto';

interface TestSocket {
  readyState: number;
  open(): void;
  finishClose(): void;
  receive(message: object): void;
}

const wire = vi.hoisted(() => ({
  sockets: [] as TestSocket[], peak: 0, onSocket: undefined as (() => void) | undefined,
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
      wire.onSocket?.();
    }

    send(): void { /* The fake relay delivers the result as a separate step. */ }

    receive(message: object): void {
      this.emit('message', JSON.stringify(message));
    }

    open(): void {
      this.readyState = wire.OPEN;
      this.emit('open');
    }

    close(): void {
      if (this.readyState >= wire.CLOSING) return;
      const abortHandshake = this.readyState === wire.CONNECTING;
      this.readyState = wire.CLOSING;
      if (abortHandshake) {
        // ws aborts a pending HTTP upgrade on the next tick: error first, then abnormal close.
        process.nextTick(() => {
          this.emit('error', new Error('WebSocket was closed before the connection was established'));
          this.finishClose();
        });
      }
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

/** Fake relay and a secret store that can stop a registration just before it commits. */
function enrollmentFixture(initial: HostCredentials, audit?: RemoteAudit) {
  wire.sockets.length = 0;
  wire.peak = 0;
  const deviceId = 'fixture-host';
  const deviceToken = 'fixture-refresh';
  const code = 'fixture-pair-code';
  const gate = () => ({ started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() });
  let read = gate();
  let save = gate();
  let saved: HostCredentials | undefined;
  let challenges = 0;
  let tokenFetch: ReturnType<typeof gate> | undefined;
  const log = vi.fn();
  const openBrowser = vi.fn(async () => undefined);
  const fetch = vi.fn(async (input: string, init: RequestInit) => {
    switch (new URL(input).pathname) {
      case '/v1/enroll/redeem': {
        const { nonce } = JSON.parse(String(init.body)) as { nonce: string };
        const hash = createHash('sha256').update(nonce).digest('hex');
        const sealedToken = await sealToKey(publicOf(initial.identity).enc, deviceToken, enrollTokenContext(hash, deviceId));
        return Response.json({ status: 'registered', hostDeviceId: deviceId, sealedToken });
      }
      case '/v1/pair/start': return Response.json({ code, expiresAt: Date.now() + 300_000 });
      case '/v1/token/challenge':
        challenges++;
        tokenFetch?.started.resolve();
        await tokenFetch?.release.promise;
        return Response.json({ challenge: 'fixture-challenge' });
      case '/v1/token': return Response.json({ accessToken: 'fixture-access', expiresAt: Date.now() + 3_600_000 });
      case '/v1/devices': return Response.json([{ deviceId }, { deviceId: 'fixture-browser' }]);
      default: throw new Error('unexpected relay route');
    }
  });
  vi.stubGlobal('fetch', fetch);
  const host = new RemoteHost({
    registry: () => { throw new Error('no browser sessions in this test'); },
    secrets: {
      get: async () => {
        read.started.resolve();
        await read.release.promise;
        return JSON.stringify(initial);
      },
      set: async (_key, value) => {
        const next = JSON.parse(value) as HostCredentials;
        if (next.deviceToken && !saved?.deviceToken) {
          save.started.resolve();
          await save.release.promise;
        }
        saved = next;
      },
    },
    pushState: () => undefined,
    log,
    broadcast: () => undefined,
    audit,
  });

  // Message handlers and sign-in polling are detached. Drain the secret-write continuation;
  // if it started a token exchange, wait through real crypto to observe the resulting socket.
  async function settle(action: () => void | Promise<void>) {
    const before = challenges;
    const connected = Promise.withResolvers<void>();
    wire.onSocket = () => connected.resolve();
    try {
      await action();
      await setImmediate();
      if (challenges > before) await connected.promise;
    } finally {
      wire.onSocket = undefined;
    }
  }

  return {
    host, log, openBrowser, fetch,
    saved: () => saved,
    holdRead: () => { read = gate(); },
    waitForRead: () => read.started.promise,
    releaseRead: () => read.release.resolve(),
    cancelWriteHold: () => save.release.resolve(),
    holdTokenFetch: () => {
      const held = tokenFetch = gate();
      return { started: held.started.promise, release: () => held.release.resolve() };
    },
    waitForEnrollment: () => save.started.promise,
    finishEnrollment: async () => {
      await settle(() => save.release.resolve());
      save = gate();
    },
    tick: () => settle(async () => { await vi.advanceTimersByTimeAsync(3_001); }),
    pairResult: async (socket: TestSocket, webPub: ReturnType<typeof publicOf>) => {
      await host.startPairing('Fixture PC');
      socket.receive({ t: 'pair.request', code, hostPub: publicOf(initial.identity), webPub });
      await host.respondPairing('approve');
      socket.receive({ t: 'pair.result', code, decision: 'approve', hostDeviceId: deviceId, hostToken: deviceToken, webDeviceId: 'fixture-browser', webPub });
      await save.started.promise;
    },
  };
}

it('stays off without scheduling reconnect when disable aborts the opening handshake', async () => {
  const f = enrollmentFixture({ identity: await generateIdentity(), relayUrl, clients: {} });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    f.releaseRead();
    await f.host.enable(relayUrl, 'fixture-enrollment');
    const [socket] = wire.sockets;
    expect(socket.readyState).toBe(wire.CONNECTING);
    await f.host.disable();
    await setImmediate(); // Drain the mock's next-tick handshake error and close.
    expect(socket.readyState).toBe(wire.CLOSED);
    expect(f.host.state().status).toBe('off');
    expect(f.host.state().detail).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    await f.tick();
    expect(wire.sockets).toEqual([socket]);
  } finally {
    f.host.close();
  }
});

it('audits a completed enable write even when disabled before it finishes', async () => {
  wire.sockets.length = 0;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vocs-enable-audit-'));
  const audit = new RemoteAudit({ dir, log: () => undefined });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let saved: HostCredentials | undefined;
  const log = vi.fn();
  const host = new RemoteHost({
    registry: () => { throw new Error('no browser sessions in this test'); },
    secrets: {
      get: async () => undefined,
      set: async (_key, value) => {
        started.resolve();
        await release.promise;
        saved = JSON.parse(value) as HostCredentials;
      },
    },
    pushState: () => undefined,
    log,
    broadcast: () => undefined,
    audit,
  });
  const enabling = host.enable(relayUrl, 'fixture-enrollment');
  try {
    await started.promise;
    await host.disable();
    expect(saved).toBeUndefined();
    release.resolve();
    await enabling;
    expect(saved?.relayUrl).toBe(relayUrl);
    expect(host.auditEntries().filter((e) => e.action === 'enable').map((e) => e.detail)).toEqual([relayUrl]);
    expect(log).toHaveBeenCalledWith('info', `remote: enabled for ${relayUrl} (new identity, not yet enrolled)`);
    expect(host.state().status).toBe('off');
    expect(wire.sockets).toHaveLength(0);
  } finally {
    host.close();
    release.resolve();
    await enabling;
    await audit.flush();
    await rm(dir, { recursive: true, force: true });
  }
});

it('does not launch sign-in or open a socket when disabled during credential loading', async () => {
  const f = enrollmentFixture({ identity: await generateIdentity(), relayUrl, clients: {} });
  const signingIn = f.host.signIn(relayUrl, f.openBrowser);
  try {
    await f.waitForRead();
    await f.host.disable();
    f.releaseRead();
    await signingIn;
    expect(f.openBrowser).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.host.state().status).toBe('off');
    expect(wire.sockets).toHaveLength(0);
  } finally {
    f.host.close();
    f.releaseRead();
    await signingIn;
  }
});

it('audits saved sign-in registration without opening a socket when disabled during the credential write', async () => {
  const initial = { identity: await generateIdentity(), relayUrl, clients: {} };
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vocs-sign-in-audit-'));
  const audit = new RemoteAudit({ dir, log: () => undefined });
  const f = enrollmentFixture(initial, audit);
  try {
    f.releaseRead();
    await f.host.signIn(relayUrl, f.openBrowser);
    await f.waitForEnrollment();
    expect(f.saved()?.deviceToken).toBeUndefined();
    await f.host.disable();
    await f.finishEnrollment();
    expect(f.saved()?.deviceId).toBe('fixture-host');
    expect(f.host.auditEntries().filter((e) => e.action === 'sign-in-registered')).toEqual([
      expect.objectContaining({ device: 'fixture-host' }),
    ]);
    expect(f.log).toHaveBeenCalledWith('info', expect.stringContaining('was added in the browser'));
    expect(f.host.state()).toMatchObject({ status: 'off', detail: undefined });
    expect(f.host.state().signIn).toBeUndefined();
    expect(wire.sockets).toHaveLength(0);
  } finally {
    f.host.close();
    f.cancelWriteHold();
    await setImmediate();
    await audit.flush();
    await rm(dir, { recursive: true, force: true });
  }
});

it('does not reconnect when disabled during the pairing result credential write', async () => {
  const webPub = publicOf(await generateIdentity());
  const f = enrollmentFixture({ identity: await generateIdentity(), relayUrl, clients: {} });
  try {
    f.releaseRead();
    await f.host.enable(relayUrl, 'fixture-enrollment');
    const [socket] = wire.sockets;
    socket.open();
    await f.pairResult(socket, webPub);
    await f.host.disable();
    await f.finishEnrollment();
    expect(f.saved()?.clients).toEqual({ 'fixture-browser': webPub });
    expect(wire.sockets).toEqual([socket]);
    expect(f.host.state().status).toBe('off');
  } finally {
    f.host.close();
    f.cancelWriteHold();
  }
});

it('does not start a second socket when a reconnect timer fires during enrollment token fetch', async () => {
  const webPub = publicOf(await generateIdentity());
  const f = enrollmentFixture({ identity: await generateIdentity(), relayUrl, clients: {} });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const token = f.holdTokenFetch();
  let enrollment: Promise<void> | undefined;
  try {
    f.releaseRead();
    await f.host.enable(relayUrl, 'fixture-enrollment');
    const [socket] = wire.sockets;
    socket.open();
    await f.pairResult(socket, webPub);
    enrollment = f.finishEnrollment();
    await token.started;
    expect(socket.readyState).toBe(wire.CLOSING);
    socket.finishClose();
    await vi.advanceTimersByTimeAsync(3_001);
    expect(wire.sockets).toEqual([socket]);
    token.release();
    await enrollment;
    await setImmediate(); // A duplicate connect would resume from the same access token.
    expect(wire.sockets).toHaveLength(2);
    expect(wire.peak).toBe(1);
  } finally {
    token.release();
    if (!enrollment) f.cancelWriteHold();
    await enrollment;
    f.host.close();
    await setImmediate();
  }
});

it('L3: owns at most one relay socket and stays stopped until a new start', async () => {
  const initial = { identity: await generateIdentity(), relayUrl, clients: {} };
  const webPub = publicOf(await generateIdentity());
  const step = fc.constantFrom(
    'start enable', 'start sign-in', 'finish start', 'pair.result', 'finish enroll',
    'open', 'drop', 'ack close', 'tick', 'disable', 'close',
  );
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });

  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 24 }), async (steps) => {
    const f = enrollmentFixture(initial);
    const { host } = f;
    let pending: { kind: 'start enable' | 'start sign-in'; done: Promise<void> } | undefined;
    let enrolling = false;
    let registered = false;
    // The only user actions that authorize new sockets are explicit starts, not late completions.
    let stoppedAt: number | undefined = 0;
    try {
      for (const [i, action] of steps.entries()) {
        const { sockets } = wire;
        const label = `after step ${i + 1}: ${action}`;
        if ((action === 'start enable' || action === 'start sign-in') && !pending && !enrolling) {
          stoppedAt = undefined;
          f.holdRead();
          pending = { kind: action, done: action === 'start enable'
            ? host.enable(relayUrl, 'fixture-enrollment') : host.signIn(relayUrl, f.openBrowser) };
          await f.waitForRead();
        } else if (action === 'finish start' && pending) {
          const before = sockets.length;
          f.releaseRead();
          await pending.done;
          if (stoppedAt === undefined) {
            registered = false; // Each explicit start reads the same unregistered fixture identity.
            if (pending.kind === 'start sign-in') {
              await f.waitForEnrollment();
              enrolling = true;
            } else {
              expect(sockets, label).toHaveLength(before + 1);
            }
          }
          pending = undefined;
        } else if (action === 'pair.result' && !pending && !enrolling && !registered) {
          const socket = sockets.find((candidate) => candidate.readyState === wire.OPEN);
          if (socket) {
            await f.pairResult(socket, webPub);
            enrolling = true;
          }
        } else if (action === 'finish enroll' && enrolling) {
          const before = sockets.length;
          await f.finishEnrollment();
          enrolling = false;
          registered = true;
          if (stoppedAt === undefined) expect(sockets, label).toHaveLength(before + 1);
        } else if (action === 'disable' || action === 'close') {
          stoppedAt = sockets.length;
          if (action === 'disable') await host.disable();
          else host.close();
        } else if (!enrolling) {
          if (action === 'open') sockets.find((socket) => socket.readyState === wire.CONNECTING)?.open();
          if (action === 'drop') sockets.find((socket) => socket.readyState <= wire.OPEN)?.finishClose();
          if (action === 'ack close') sockets.find((socket) => socket.readyState === wire.CLOSING)?.finishClose();
          if (action === 'tick') await f.tick();
        }
        await setImmediate(); // Observe next-tick handshake aborts before checking the invariant.
        expect(wire.peak, label).toBeLessThanOrEqual(1);
        if (stoppedAt !== undefined) {
          expect(sockets, `${label}: sockets constructed while stopped`).toHaveLength(stoppedAt);
          expect(sockets.filter((socket) => socket.readyState <= wire.OPEN), label).toHaveLength(0);
          expect(host.state().status, label).toBe('off');
        }
      }
    } finally {
      host.close();
      f.releaseRead();
      if (enrolling) await f.finishEnrollment();
      else f.cancelWriteHold();
      await pending?.done;
      await setImmediate();
      host.close();
      vi.clearAllTimers();
    }
  }), {
    numRuns,
    seed,
    examples: [
      [['start enable', 'finish start', 'open', 'drop', 'tick', 'drop', 'disable', 'tick', 'start enable', 'close', 'finish start']],
      [['start enable', 'finish start', 'disable', 'tick']],
      [['start sign-in', 'disable', 'finish start']],
      [['start sign-in', 'finish start', 'disable', 'finish enroll']],
      [['start enable', 'finish start', 'open', 'pair.result', 'disable', 'finish enroll']],
      [['start enable', 'finish start', 'open', 'pair.result', 'finish enroll', 'ack close', 'open', 'drop', 'tick']],
      [['start sign-in', 'finish start', 'finish enroll', 'open']],
    ],
  });
}, 15_000);
