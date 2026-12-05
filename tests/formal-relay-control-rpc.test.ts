/**
 * L3 formal check (bounded fast-check model, not exhaustive proof): every forwarded control request
 * settles exactly once, by a matching reply on the socket that carried it, timeout, socket close or
 * supersession, and neither pending-request cap is exceeded.
 * Known surviving mutants: removing `pending.hostId !== hostId` alone, or `pending.socket !== ws`
 * alone. The delivering socket's fixed host tag, the current-socket checks and the synchronous
 * supersession in `opened()` mask each one; the test does not forge host tags or bypass `opened()`.
 * Not covered: repeated attempts to resolve one promise, auth or HTTP routing, revocation,
 * malformed frames, caller abort, principal expiry, send failures, discovery fan-out, Durable
 * Object hibernation and restart.
 */
import fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { ControlHostBridge } from '../relay/src/control-host';
import type { SocketRegistry } from '../relay/src/hub';
import { ControlError, type ControlReply } from '../src/shared/control';
import { memStore } from './fake-relay';

// Specification values, deliberately not read from the bridge under test.
const TIMEOUT = 5_000;
const TOTAL_CAP = 32;
const CONTROLLER_CAP = 8;
const ACCOUNT = 'github:100';
const INSTANCE = '00000000-0000-4000-8000-000000000000';
const UNAVAILABLE = { kind: 'resolved', reply: { ok: false, error: 'unavailable' } } as const;

type Outcome = { kind: 'resolved'; reply: ControlReply } | { kind: 'rejected'; error: unknown };
type Call = {
  key: string;
  host: number;
  socket: number | undefined;
  controller: number;
  deadline: number | undefined;
  expected?: Outcome;
  observed: Outcome[];
};
type Frame = { id: string; hostId: string; principal: { controllerId: string }; request: { params: { sessionId: string } } };

function controllerId(index: number): string {
  return `00000000-0000-4000-8000-00000000000${index + 1}`;
}

async function fixture() {
  const store = memStore();
  const wire = new Map<string, { frame: Frame; socket: number }[]>();
  const makeSocket = (host: number, index: number) => {
    const id = `host-${host}`;
    return {
      id, index, open: true, metadata: null as unknown,
      send(raw: string) {
        const frame = JSON.parse(raw) as Frame;
        const key = frame.request.params.sessionId;
        const frames = wire.get(key) ?? [];
        frames.push({ frame, socket: index });
        wire.set(key, frames);
      },
      close() { this.open = false; },
    };
  };
  const sockets: ReturnType<typeof makeSocket>[] = [];
  const registry: SocketRegistry<(typeof sockets)[number]> = {
    tags: (ws) => [`host:${ws.id}`],
    byTag: (tag) => sockets.filter((ws) => `host:${ws.id}` === tag),
    attachment: (ws) => ws.metadata,
    attach: (ws, value) => { ws.metadata = value; },
    isOpen: (ws) => ws.open,
  };
  const bridge = new ControlHostBridge({ store, sockets: registry });
  const open = (host: number) => {
    const ws = makeSocket(host, sockets.length);
    sockets.push(ws);
    bridge.opened(ws, ws.id);
    return ws.index;
  };
  for (const host of [0, 1]) {
    const id = `host-${host}`;
    await store.put(`device:${ACCOUNT}:${id}`, { kind: 'host', deviceId: id });
    open(host);
  }
  return { bridge, sockets, wire, open };
}

const step = fc.oneof(
  fc.record({ kind: fc.constant('call' as const), count: fc.constantFrom(1, 9, 33),
    controller: fc.integer({ min: 0, max: 4 }), host: fc.integer({ min: 0, max: 1 }), spread: fc.boolean() }),
  fc.record({ kind: fc.constant('reply' as const), newest: fc.boolean(),
    via: fc.constantFrom('original', 'current', 'otherHost', 'superseded', 'closing'), closeDuringReply: fc.boolean() }),
  fc.record({ kind: fc.constant('replace' as const), host: fc.integer({ min: 0, max: 1 }) }),
  fc.record({ kind: fc.constant('close' as const), host: fc.integer({ min: 0, max: 1 }) }),
  fc.record({ kind: fc.constant('tick' as const), ms: fc.constantFrom(1, TIMEOUT - 1, TIMEOUT) }),
);

it('L3: forwarded control calls settle exactly once, with matching replies and bounded admission', async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 24 }), async (steps) => {
    vi.useFakeTimers({ now: 0 });
    try {
      const { bridge, sockets, wire, open } = await fixture();
      const calls: Call[] = [];
      const current = new Map([[0, 0], [1, 1]]);
      const superseded = new Map<number, number>(); // socket -> host
      const signal = new AbortController().signal;
      let now = 0;
      const retire = (host: number, socket: number) => {
        if (current.get(host) === socket) current.delete(host);
        for (const call of calls) if (call.socket === socket) call.expected ??= UNAVAILABLE;
      };
      const close = (host: number, socket: number) => {
        superseded.delete(socket);
        retire(host, socket);
        const ws = sockets[socket];
        ws.close();
        bridge.closed(ws);
      };
      const check = (label: string) => {
        const ids = new Set<string>();
        expect(wire.size, `${label}: forwarded request count`).toBe(calls.filter((call) => call.deadline !== undefined).length);
        for (const call of calls) {
          const frames = wire.get(call.key) ?? [];
          expect(frames, `${label}: forwards of ${call.key}`).toHaveLength(call.deadline === undefined ? 0 : 1);
          const sent = frames[0];
          if (sent) {
            expect(sent.socket, `${label}: socket for ${call.key}`).toBe(call.socket);
            expect(sent.frame.hostId).toBe(`host-${call.host}`);
            expect(sent.frame.principal.controllerId).toBe(controllerId(call.controller));
            expect(ids.has(sent.frame.id), `${label}: reused request ID`).toBe(false);
            ids.add(sent.frame.id);
          }
          expect(call.observed, `${label}: settlements of ${call.key}`).toEqual(call.expected ? [call.expected] : []);
        }
      };
      for (const [index, action] of steps.entries()) {
        const label = `step ${index}: ${JSON.stringify(action)}`;
        switch (action.kind) {
          case 'call':
            // Start a burst without awaiting outstanding RPCs, including calls competing for the last slot.
            for (let i = 0; i < action.count; i++) {
              const host = (action.host + (action.spread ? i : 0)) % 2;
              const controller = (action.controller + (action.spread ? i : 0)) % 5;
              const active = calls.filter((call) => !call.expected);
              const socket = current.get(host);
              const error = socket === undefined ? 'unavailable'
                : active.length >= TOTAL_CAP || active.filter((call) => call.controller === controller).length >= CONTROLLER_CAP ? 'busy'
                  : undefined;
              const call: Call = { key: `request-${calls.length}`, host, controller, socket: error ? undefined : socket,
                deadline: error ? undefined : now + TIMEOUT,
                expected: error ? { kind: 'rejected', error } : undefined, observed: [] };
              calls.push(call);
              void bridge.call({ accountId: ACCOUNT, controllerId: controllerId(controller), scopes: ['control:discover'], validUntil: 1_000_000 },
                `host-${host}`, { method: 'sessions.get', params: { instanceId: INSTANCE, projectId: 'project', sessionId: call.key } }, signal)
                .then((reply) => { call.observed.push({ kind: 'resolved', reply }); },
                  (error: unknown) => { call.observed.push({ kind: 'rejected', error: error instanceof ControlError ? error.code : error }); });
            }
            break;
          case 'reply': {
            // Keep settled requests selectable for duplicate/late replies, but challenge
            // the socket fence with IDs that still have a pending caller.
            const allowSettled = action.via === 'original' || action.via === 'current';
            const candidates = calls.filter((call) => call.socket !== undefined && (allowSettled || !call.expected));
            const target = action.newest ? candidates.at(-1) : candidates[0];
            if (target?.socket === undefined) break;
            const replyHost = action.via === 'otherHost' ? 1 - target.host : target.host;
            const socket = action.via === 'original' || action.via === 'closing' ? target.socket
              : action.via === 'superseded' ? [...superseded].find(([, host]) => host === replyHost)?.[0]
                : current.get(replyHost);
            if (socket === undefined) break;
            const sent = wire.get(target.key)?.[0];
            if (!sent) throw new Error(`No frame for ${target.key}`);
            const ws = sockets[socket];
            const result = { key: target.key, step: index };
            if (action.via === 'closing') {
              // A queued message can reach the bridge after readyState changes but before
              // the close callback. It must not settle the call ahead of that callback.
              ws.close();
              current.delete(replyHost);
            }
            const response = bridge.response(ws, ws.id, ACCOUNT,
              JSON.stringify({ t: 'control.response', id: sent.frame.id, ok: true, result }));
            if (action.via !== 'closing' && action.closeDuringReply) close(replyHost, socket);
            else if (socket === target.socket && current.get(target.host) === socket) {
              target.expected ??= { kind: 'resolved', reply: { ok: true, result } };
            }
            await response;
            if (action.via === 'closing') {
              await vi.advanceTimersByTimeAsync(0);
              check(`${label} before close callback`);
              close(replyHost, socket);
            }
            break;
          }
          case 'replace': {
            const previous = current.get(action.host);
            // Supersession settles work without physically closing the previous connection.
            if (previous !== undefined) {
              superseded.set(previous, action.host);
              retire(action.host, previous);
            }
            current.set(action.host, open(action.host));
            break;
          }
          case 'close': {
            const socket = current.get(action.host);
            if (socket !== undefined) close(action.host, socket);
            break;
          }
          case 'tick':
            now += action.ms;
            for (const call of calls) {
              if (call.deadline !== undefined && call.deadline <= now) call.expected ??= UNAVAILABLE;
            }
            await vi.advanceTimersByTimeAsync(action.ms);
            break;
        }
        await vi.advanceTimersByTimeAsync(0);
        check(label);
      }
      // Leave no generated request pending; missing settlements must fail without hanging the test.
      for (const call of calls) call.expected ??= UNAVAILABLE;
      await vi.advanceTimersByTimeAsync(TIMEOUT);
      check('final timeout drain');
    } finally {
      vi.useRealTimers();
    }
  }), {
    numRuns: 96,
    seed: process.env.CI ? 20261201 : undefined,
    examples: [
      [[
        { kind: 'call', count: 33, host: 0, controller: 0, spread: true },
        { kind: 'tick', ms: TIMEOUT - 1 },
        { kind: 'reply', newest: true, via: 'original', closeDuringReply: false },
        { kind: 'reply', newest: true, via: 'original', closeDuringReply: false },
        { kind: 'call', count: 1, host: 1, controller: 4, spread: false },
        { kind: 'reply', newest: false, via: 'original', closeDuringReply: true },
        { kind: 'tick', ms: 1 },
        { kind: 'reply', newest: false, via: 'original', closeDuringReply: false },
        { kind: 'reply', newest: true, via: 'original', closeDuringReply: false },
        { kind: 'call', count: 9, host: 1, controller: 0, spread: false },
      ]],
      [[
        { kind: 'call', count: 9, host: 0, controller: 0, spread: false },
        { kind: 'call', count: 1, host: 1, controller: 1, spread: false },
        { kind: 'replace', host: 0 },
        { kind: 'call', count: 1, host: 0, controller: 0, spread: false },
        { kind: 'reply', newest: false, via: 'current', closeDuringReply: false },
        { kind: 'reply', newest: false, via: 'original', closeDuringReply: true },
        { kind: 'reply', newest: true, via: 'original', closeDuringReply: false },
      ]],
      [[
        { kind: 'replace', host: 0 },
        { kind: 'call', count: 1, host: 0, controller: 0, spread: false },
        { kind: 'call', count: 1, host: 1, controller: 1, spread: false },
        { kind: 'reply', newest: false, via: 'otherHost', closeDuringReply: false },
        { kind: 'reply', newest: false, via: 'superseded', closeDuringReply: false },
        { kind: 'reply', newest: false, via: 'original', closeDuringReply: false },
        { kind: 'reply', newest: true, via: 'closing', closeDuringReply: false },
      ]],
    ],
  });
}, 30_000);
