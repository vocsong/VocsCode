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
  const sockets = [0, 1].map((index) => {
    const id = `host-${index}`;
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
  });
  const registry: SocketRegistry<(typeof sockets)[number]> = {
    tags: (ws) => [`host:${ws.id}`],
    byTag: (tag) => sockets.filter((ws) => `host:${ws.id}` === tag),
    attachment: (ws) => ws.metadata,
    attach: (ws, value) => { ws.metadata = value; },
    isOpen: (ws) => ws.open,
  };
  const bridge = new ControlHostBridge({ store, sockets: registry });
  for (const ws of sockets) {
    await store.put(`device:${ACCOUNT}:${ws.id}`, { kind: 'host', deviceId: ws.id });
    bridge.opened(ws, ws.id);
  }
  return { bridge, sockets, wire };
}

const step = fc.oneof(
  fc.record({ kind: fc.constant('call' as const), count: fc.constantFrom(1, 9, 33),
    controller: fc.integer({ min: 0, max: 4 }), host: fc.integer({ min: 0, max: 1 }), spread: fc.boolean() }),
  fc.record({ kind: fc.constant('reply' as const), newest: fc.boolean(), closeDuringReply: fc.boolean() }),
  fc.record({ kind: fc.constant('close' as const), host: fc.integer({ min: 0, max: 1 }) }),
  fc.record({ kind: fc.constant('tick' as const), ms: fc.constantFrom(1, TIMEOUT - 1, TIMEOUT) }),
);

it('L3: forwarded control calls settle exactly once, with matching replies and bounded admission', async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 24 }), async (steps) => {
    vi.useFakeTimers({ now: 0 });
    try {
      const { bridge, sockets, wire } = await fixture();
      const calls: Call[] = [];
      const online = new Set([0, 1]);
      const signal = new AbortController().signal;
      let now = 0;
      const close = (host: number) => {
        online.delete(host);
        for (const call of calls) if (call.host === host && !call.expected) call.expected = UNAVAILABLE;
        const ws = sockets[host];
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
            expect(sent.socket, `${label}: socket for ${call.key}`).toBe(call.host);
            expect(sent.frame.hostId).toBe(sockets[call.host].id);
            expect(sent.frame.principal.controllerId).toBe(controllerId(call.controller));
            expect(ids.has(sent.frame.id), `${label}: reused request ID`).toBe(false);
            ids.add(sent.frame.id);
          }
          expect(call.observed, `${label}: settlements of ${call.key}`).toEqual(call.expected ? [call.expected] : []);
        }
      };
      for (const [index, action] of steps.entries()) {
        switch (action.kind) {
          case 'call':
            // Start a burst without awaiting outstanding RPCs, including calls competing for the last slot.
            for (let i = 0; i < action.count; i++) {
              const host = (action.host + (action.spread ? i : 0)) % 2;
              const controller = (action.controller + (action.spread ? i : 0)) % 5;
              const active = calls.filter((call) => !call.expected);
              const error = !online.has(host) ? 'unavailable'
                : active.length >= TOTAL_CAP || active.filter((call) => call.controller === controller).length >= CONTROLLER_CAP ? 'busy'
                  : undefined;
              const call: Call = { key: `request-${calls.length}`, host, controller,
                deadline: error ? undefined : now + TIMEOUT,
                expected: error ? { kind: 'rejected', error } : undefined, observed: [] };
              calls.push(call);
              void bridge.call({ accountId: ACCOUNT, controllerId: controllerId(controller), scopes: ['control:discover'], validUntil: 1_000_000 },
                sockets[host].id, { method: 'sessions.get', params: { instanceId: INSTANCE, projectId: 'project', sessionId: call.key } }, signal)
                .then((reply) => { call.observed.push({ kind: 'resolved', reply }); },
                  (error: unknown) => { call.observed.push({ kind: 'rejected', error: error instanceof ControlError ? error.code : error }); });
            }
            break;
          case 'reply': {
            // Keep settled requests selectable so duplicate and late replies are ordinary steps.
            const forwarded = calls.filter((call) => call.deadline !== undefined);
            const target = action.newest ? forwarded.at(-1) : forwarded[0];
            if (!target) break;
            const sent = wire.get(target.key)?.[0];
            if (!sent) throw new Error(`No frame for ${target.key}`);
            const ws = sockets[target.host];
            const result = { key: target.key, step: index };
            const response = bridge.response(ws, ws.id, ACCOUNT,
              JSON.stringify({ t: 'control.response', id: sent.frame.id, ok: true, result }));
            if (action.closeDuringReply) close(target.host);
            else target.expected ??= { kind: 'resolved', reply: { ok: true, result } };
            await response;
            break;
          }
          case 'close':
            close(action.host);
            break;
          case 'tick':
            now += action.ms;
            for (const call of calls) {
              if (call.deadline !== undefined && call.deadline <= now) call.expected ??= UNAVAILABLE;
            }
            await vi.advanceTimersByTimeAsync(action.ms);
            break;
        }
        await vi.advanceTimersByTimeAsync(0);
        check(`step ${index}: ${JSON.stringify(action)}`);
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
    examples: [[[
      { kind: 'call', count: 33, host: 0, controller: 0, spread: true },
      { kind: 'tick', ms: TIMEOUT - 1 },
      { kind: 'reply', newest: true, closeDuringReply: false },
      { kind: 'reply', newest: true, closeDuringReply: false },
      { kind: 'call', count: 1, host: 1, controller: 4, spread: false },
      { kind: 'reply', newest: false, closeDuringReply: true },
      { kind: 'tick', ms: 1 },
      { kind: 'reply', newest: false, closeDuringReply: false },
      { kind: 'reply', newest: true, closeDuringReply: false },
      { kind: 'call', count: 9, host: 1, controller: 0, spread: false },
    ]]],
  });
}, 30_000);
