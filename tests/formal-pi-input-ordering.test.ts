/**
 * L3 formal check (bounded fast-check model, not exhaustive proof): every accepted input reaches Pi
 * as a prompt RPC exactly once, FIFO within each mode with pending steers ahead of follow-ups, and
 * each published `queued` count equals the inputs Pi has not acknowledged. This is not global FIFO.
 * Not covered: startup, external or runtime-originated prompts, transport errors, the live CLI or
 * SDK protocol.
 */
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { PiAdapter } from '../src/main/harness/pi';
import { makeTestHarnessContext } from './support/harness-context';
import { emptyUsage } from '../src/main/models/static-models';
import { deferred } from '../src/main/util/async';
import type { SessionEvent, SessionMeta } from '../src/shared/types';

vi.mock('../src/main/harness/spawn', async (original) => ({
  ...await original<typeof import('../src/main/harness/spawn')>(),
  shutdownChild: vi.fn(async () => {}),
}));

const rpcTypes = ['prompt', 'abort', 'get_session_stats'] as const;
type RpcType = typeof rpcTypes[number];
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

// The same primed adapter/RPC boundary as pi-steering.test.ts, with all three replies gated.
function fixture(observe: { queued(count: number): void; prompt(text: string): void; acknowledge(text: string): void }) {
  const meta = { config: { harness: 'pi', permissionMode: 'ask' }, usage: emptyUsage(), cwd: '.', harnessRef: {}, queued: 0 } as SessionMeta;
  const errors: unknown[] = [];
  const ctx = makeTestHarnessContext({
    session: () => meta,
    emit: (event: SessionEvent) => { if (event.type === 'error') errors.push(event.message); },
    updateMeta: (patch: Partial<SessionMeta>) => {
      Object.assign(meta, patch);
      if (patch.queued !== undefined) observe.queued(patch.queued);
    },
    updateRef: () => {},
    log: () => {},
  });
  const adapter = new PiAdapter(ctx);
  const rpc = adapter as unknown as {
    child: unknown;
    extensionCapabilities: Set<string>;
    request(type: string, extra?: { message?: string }): Promise<unknown>;
    handleLine(line: string): void;
  };
  const replies: Record<RpcType, (() => void)[]> = { prompt: [], abort: [], get_session_stats: [] };
  let active = false;
  rpc.child = {};
  rpc.extensionCapabilities = new Set(['approvals', 'tools', 'subagents']);
  rpc.request = async (type, extra) => {
    if (type !== 'prompt' && type !== 'abort' && type !== 'get_session_stats') return {};
    const text = type === 'prompt' ? extra?.message ?? '<missing message>' : undefined;
    if (text !== undefined) {
      observe.prompt(text);
      active = true;
    }
    const response = deferred<unknown>();
    replies[type].push(() => {
      if (text !== undefined) observe.acknowledge(text);
      response.resolve({});
    });
    return response.promise;
  };
  const reply = (type: RpcType) => replies[type].shift()?.();
  const settleTurn = () => {
    if (!active) return;
    active = false;
    rpc.handleLine(JSON.stringify({ type: 'agent_settled' }));
  };
  return {
    adapter, meta, errors, settleTurn, reply,
    clearExtensionCapabilities: () => rpc.extensionCapabilities.clear(),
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
  it('keeps a draining follow-up queued until Pi acknowledges it', async () => {
    const reports: number[] = [];
    const prompted: string[] = [];
    const acknowledged: string[] = [];
    const f = fixture({
      queued: (count) => reports.push(count),
      prompt: (text) => prompted.push(text),
      acknowledge: (text) => acknowledged.push(text),
    });
    try {
      const first = f.adapter.send({ text: 'first', mode: 'queue' });
      await tick();
      await f.adapter.send({ text: 'follow-up', mode: 'queue' });
      expect(f.meta.queued).toBe(2);
      f.reply('prompt');
      await first;
      expect(f.meta.queued).toBe(1);
      reports.length = 0;

      f.settleTurn();
      f.reply('get_session_stats');
      await tick();
      expect(prompted).toEqual(['first', 'follow-up']);
      expect(acknowledged).toEqual(['first']);
      expect(reports, 'queued reports while the follow-up is unacknowledged').not.toContain(0);
      expect(f.meta.queued).toBe(1);

      f.reply('prompt');
      await tick();
      expect(f.meta.queued).toBe(0);
      expect(f.errors).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('clears the queued count when a draining follow-up is rejected before dispatch', async () => {
    const f = fixture({ queued: () => {}, prompt: () => {}, acknowledge: () => {} });
    try {
      const first = f.adapter.send({ text: 'first', mode: 'queue' });
      await tick();
      await f.adapter.send({ text: 'follow-up', mode: 'queue' });
      expect(f.meta.queued).toBe(2);
      f.reply('prompt');
      await first;
      expect(f.meta.queued).toBe(1);

      f.clearExtensionCapabilities();
      f.settleTurn();
      f.reply('get_session_stats');
      await tick();

      expect(f.errors).toEqual([expect.stringContaining('Pi queued input failed')]);
      expect(f.meta.queued).toBe(0);
    } finally {
      await f.close();
    }
  });

  // Check each facet separately so a bad count cannot hide a delivery-order counterexample.
  it.each(['exactly once, FIFO within each mode with steer priority', 'queued count'] as const)('L3: %s', async (facet) => {
    await fc.assert(fc.asyncProperty(fc.array(command, { maxLength: 24 }), async (steps) => {
      // Not global FIFO: urgent steers take priority, and a prompt only leaves the count when Pi acknowledges it.
      const accepted: { mode: 'queue' | 'steer'; text: string }[] = [];
      const prompted = new Set<string>();
      const acknowledged = new Set<string>();
      const prompts: { actual: string; expected: string | undefined }[] = [];
      const reports: { actual: number; expected: number }[] = [];
      const undelivered = () => accepted.filter(({ text }) => !acknowledged.has(text));
      const f = fixture({
        prompt(actual) {
          const steerPending = undelivered().some(({ mode }) => mode === 'steer');
          const next = accepted.find(({ mode, text }) => mode === (steerPending ? 'steer' : 'queue') && !prompted.has(text));
          prompts.push({ actual, expected: next?.text });
          prompted.add(actual);
        },
        acknowledge: (text) => { acknowledged.add(text); },
        queued: (actual) => reports.push({ actual, expected: undelivered().length }),
      });
      const check = (step: string) => {
        expect(f.errors, step).toEqual([]);
        const stepPrompts = prompts.splice(0);
        const stepReports = reports.splice(0);
        if (facet === 'queued count') {
          for (const { actual, expected } of stepReports) expect(actual, `${step}: queued report`).toBe(expected);
          expect(f.meta.queued, `${step}: queued after checkpoint`).toBe(undelivered().length);
        } else {
          for (const { actual, expected } of stepPrompts) expect(actual, `${step}: prompt RPC`).toBe(expected);
        }
      };
      try {
        for (const [index, action] of steps.entries()) {
          switch (action) {
            case 'queue':
            case 'steer': {
              const text = `${action} ${index}`;
              accepted.push({ mode: action, text });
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
        expect(undelivered(), 'all accepted inputs must be acknowledged after drain').toEqual([]);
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
