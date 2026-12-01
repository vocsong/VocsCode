import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { PiAdapter } from '../src/main/harness/pi';
import type { HarnessContext } from '../src/main/harness/types';
import { emptyUsage } from '../src/main/models/static-models';
import { deferred, type Deferred } from '../src/main/util/async';
import type { SessionEvent, SessionMeta } from '../src/shared/types';

vi.mock('../src/main/harness/spawn', async (original) => ({
  ...await original<typeof import('../src/main/harness/spawn')>(),
  shutdownChild: vi.fn(async () => {}),
}));

const rpcTypes = ['prompt', 'abort', 'get_session_stats'] as const;
type RpcType = typeof rpcTypes[number];
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

// The same primed adapter/RPC boundary as pi-steering.test.ts, with all three replies gated.
function fixture(onQueued: (queued: number) => void) {
  const meta = { config: { harness: 'pi', permissionMode: 'ask' }, usage: emptyUsage(), cwd: '.', harnessRef: {}, queued: 0 } as SessionMeta;
  const errors: unknown[] = [];
  const ctx = {
    session: () => meta,
    emit: (event: SessionEvent) => { if (event.type === 'error') errors.push(event.message); },
    updateMeta: (patch: Partial<SessionMeta>) => {
      Object.assign(meta, patch);
      if (patch.queued !== undefined) onQueued(patch.queued);
    },
    updateRef: () => {},
    log: () => {},
  } as unknown as HarnessContext;
  const adapter = new PiAdapter(ctx);
  const rpc = adapter as unknown as {
    child: unknown;
    extensionCapabilities: Set<string>;
    request(type: string, extra?: { message?: string }): Promise<unknown>;
    handleLine(line: string): void;
  };
  const replies: Record<RpcType, Deferred<unknown>[]> = { prompt: [], abort: [], get_session_stats: [] };
  const received: string[] = [];
  let active = false;
  rpc.child = {};
  rpc.extensionCapabilities = new Set(['approvals', 'tools', 'subagents']);
  rpc.request = async (type, extra) => {
    if (type !== 'prompt' && type !== 'abort' && type !== 'get_session_stats') return {};
    if (type === 'prompt') {
      // Receipt is at the RPC boundary, not when its response later reaches the adapter.
      received.push(extra?.message ?? '<missing message>');
      active = true;
    }
    const reply = deferred<unknown>();
    replies[type].push(reply);
    return reply.promise;
  };
  const reply = (type: RpcType) => replies[type].shift()?.resolve({});
  const settleTurn = () => {
    if (!active) return;
    active = false;
    rpc.handleLine(JSON.stringify({ type: 'agent_settled' }));
  };
  return {
    adapter, meta, errors, received, settleTurn, reply,
    // An abort can be acknowledged after the settled signal, before or after its stats reply.
    ackAbort: () => { if (!active) reply('abort'); },
    async close() {
      await adapter.dispose();
      for (const type of rpcTypes) while (replies[type].length) reply(type);
      await tick();
    },
  };
}

const command = fc.constantFrom('queue', 'steer', 'ack prompt', 'settle turn', 'reply stats', 'ack abort');

describe('Pi input ordering', () => {
  // Check each facet separately so a bad count cannot hide a delivery-order counterexample.
  it.each(['FIFO exactly once', 'queued count'] as const)('L3: %s', async (facet) => {
    await fc.assert(fc.asyncProperty(fc.array(command, { maxLength: 24 }), async (steps) => {
      // Model: a single acceptance log, independent of the adapter's queue and dispatch chain.
      const accepted: string[] = [];
      const reports: { actual: number; expected: number }[] = [];
      const undelivered = (): number => accepted.filter((text) => !f.received.includes(text)).length;
      const f = fixture((actual) => reports.push({ actual, expected: undelivered() }));
      const check = (step: string) => {
        expect(f.errors, step).toEqual([]);
        if (facet === 'FIFO exactly once') {
          expect(f.received, step).toEqual(accepted.slice(0, f.received.length));
        } else {
          for (const { actual, expected } of reports.splice(0)) expect(actual, `${step}: queued report`).toBe(expected);
          expect(f.meta.queued, `${step}: queued after checkpoint`).toBe(undelivered());
        }
      };
      try {
        for (const [index, action] of steps.entries()) {
          switch (action) {
            case 'queue':
            case 'steer': {
              const text = `${action} ${index}`;
              accepted.push(text);
              void f.adapter.send({ text, mode: action }).catch((error) => f.errors.push(error));
              break;
            }
            case 'ack prompt': f.reply('prompt'); break;
            case 'settle turn': f.settleTurn(); break;
            case 'reply stats': f.reply('get_session_stats'); break;
            case 'ack abort': f.ackAbort(); break;
          }
          await tick();
          check(`step ${index}: ${action}`);
        }
        // Give every accepted input a turn even when the generated prefix stops mid-cancellation.
        for (let i = 0; i <= accepted.length; i++) {
          f.reply('prompt');
          f.settleTurn();
          f.ackAbort();
          f.reply('get_session_stats');
          await tick();
          check(`drain ${i}`);
        }
        expect(f.received).toHaveLength(accepted.length);
      } finally {
        await f.close();
      }
    }), {
      numRuns: 64,
      seed: process.env.CI ? 20261201 : undefined,
      examples: [[[
        'steer', 'ack prompt', 'queue', 'steer', 'steer', 'settle turn', 'ack abort', 'reply stats',
        'ack prompt', 'settle turn', 'reply stats', 'ack abort',
      ]]],
    });
  }, 15_000);
});
