import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { bridgeCompute } from '../relay/src/bot-compute';
import { directFirst, relayStream } from '../src/main/bot-compute-relay';

function endpoint(deviceId: string) {
  const session = { accountId: 'verified', deviceId, optedIn: true, kind: 'host' };
  let receive = (_data: unknown) => {};
  let end = () => {};
  return {
    session, current: () => session, bufferedAmount: 0,
    send: vi.fn((_bytes: Uint8Array) => {}), close: vi.fn(),
    listen(data: typeof receive, closed: typeof end) { receive = data; end = closed; },
    inject: (data: unknown) => receive(data), disconnect: () => end(),
  };
}

it.each([{ optedIn: false }, { accountId: 'other' }, { accountId: '' }, { kind: 'web' }, { deviceId: 'a' }])('denies invalid device %o', change => {
  const a = endpoint('a'), b = endpoint('b');
  Object.assign(b.session, change);
  expect(bridgeCompute(a, b)).toBe(false);
  expect(a.close).toHaveBeenCalled();
  expect(b.close).toHaveBeenCalled();
});

it('forwards only between original live sessions and stops both directions on opt-out', () => {
  const a = endpoint('a'), b = endpoint('b');
  expect(bridgeCompute(a, b)).toBe(true);
  a.inject(Uint8Array.of(1));
  b.inject(Uint8Array.of(2));
  a.session.optedIn = false;
  b.inject(Uint8Array.of(3));
  a.session.optedIn = true;
  a.inject(Uint8Array.of(4));
  expect(a.send.mock.calls).toEqual([[Uint8Array.of(2)]]);
  expect(b.send.mock.calls).toEqual([[Uint8Array.of(1)]]);
});

it.each(['{"to":"trusted"}', new Uint8Array(65537), new Uint8Array(0)])('drops malformed or oversized traffic %#', data => {
  const a = endpoint('a'), b = endpoint('b');
  bridgeCompute(a, b);
  a.inject(data);
  expect(b.send).not.toHaveBeenCalled();
  expect(a.close).toHaveBeenCalled();
});

it('streams opaque binary data in both directions and tears down on hostile text', () => {
  const socket = endpoint('a');
  const stream = relayStream(socket);
  stream.write(Buffer.alloc(65537));
  expect(socket.send.mock.calls.map(([bytes]) => bytes.length)).toEqual([65536, 1]);
  socket.inject(Uint8Array.of(255));
  expect(stream.read()).toEqual(Buffer.from([255]));
  socket.inject('spoof');
  expect(stream.destroyed).toBe(true);
});

it('never retries authentication or handoff through another path', async () => {
  const raw = new PassThrough();
  const relay = vi.fn(async () => raw);
  const dial = directFirst(async () => raw, () => true, relay);
  expect(await dial()).toBe(raw);
  raw.destroy();
  expect(relay).not.toHaveBeenCalled();
});

it('falls back only on explicit unreachability with permission, using the same channel', async () => {
  const raw = new PassThrough();
  const relay = vi.fn(async () => raw);
  const offline = async () => { throw Object.assign(new Error('offline'), { code: 'EHOSTUNREACH' }); };
  await expect(directFirst(offline, () => false, relay)()).rejects.toThrow('offline');
  const denied = async () => { throw new Error('revoked'); };
  await expect(directFirst(denied, () => true, relay)()).rejects.toThrow('revoked');
  expect(await directFirst(offline, () => true, relay)()).toBe(raw);
  expect(relay).toHaveBeenCalledTimes(1);
});

it('closes a pending fallback when local consent changes', async () => {
  const raw = new PassThrough();
  let enabled = true;
  const dial = directFirst(async () => { throw Object.assign(new Error(), { code: 'ETIMEDOUT' }); },
    () => enabled, async () => { enabled = false; return raw; });
  await expect(dial()).rejects.toThrow('disabled');
  expect(raw.destroyed).toBe(true);
});

it('rejects account rebinding and slow consumers even on an established bridge', () => {
  for (const rebind of [true, false]) {
    const a = endpoint('a'), b = endpoint('b');
    bridgeCompute(a, b);
    if (rebind) a.session.accountId = b.session.accountId = 'other';
    else b.bufferedAmount = 524288;
    a.inject(Uint8Array.of(1));
    expect(b.send).not.toHaveBeenCalled();
    expect(a.close).toHaveBeenCalled();
  }
});
