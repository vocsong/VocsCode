/**
 * L3 formal checks for SessionCompactionController: bounded fast-check models, not exhaustive proof.
 * Exclusivity: at most one compaction runs per session. The threshold and reported usage stay fixed,
 * so every running compaction also holds the auto-compaction latch: the in-flight guard in
 * `maybeAutoCompact` is masked and a mutant that removes it survives. A threshold change during a
 * manual compaction is not modelled.
 * Window: the recorded auto-compaction window is the newest sent window that has not been rejected.
 * A pending window is recorded on purpose, so another usage report does not send it again. The model
 * assumes the engine applies window writes in send order even when replies arrive out of order (for
 * Claude, the CLI handling `apply_flag_settings` in stdin order), which this repo does not test.
 * Not covered: real harness protocols, runtime replacement, restarts.
 */
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, SessionMeta } from '../src/shared/types';
import type { HarnessAdapter } from '../src/main/harness/types';
import { SessionCompactionController } from '../src/main/session-compaction';
import type { ActiveSession } from '../src/main/session-types';
import { defaultSettings } from '../src/main/settings';
import { deferred, type Deferred } from '../src/main/util/async';

const engineRejection = new Error('scripted engine rejection');
const sessionIds = ['a', 'b'] as const;
const options = { numRuns: 64, seed: process.env.CI ? 20261201 : undefined };
const drain = () => vi.advanceTimersByTimeAsync(0);

function session(id: string, methods: Pick<HarnessAdapter, 'compact' | 'setAutoCompactionWindow'>) {
  const meta: SessionMeta = {
    id, title: id, createdAt: 0, updatedAt: 0, status: 'idle', cwd: '.', harnessRef: {}, queued: 0,
    config: { harness: 'native', projectRoot: '.', permissionMode: 'ask' },
    usage: {
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      reasoningTokens: 0, costUsd: 0, turns: 1, contextTokens: 250_000,
    },
  };
  const idle = async () => undefined;
  const active: ActiveSession = {
    adapter: {
      id: 'native', busy: false, start: idle, send: idle, interrupt: idle, dispose: idle,
      setModel: idle, setEffort: idle, setPermissionMode: idle, ...methods,
    },
    startupDispatched: true, starting: null, tearingDown: false, uncertain: false, disposal: null,
    nativeChildren: new Map(), ongoingBySource: new Map(), deferredTurnNotice: null,
    deferredGoalContinuation: null, ongoingSettleTimer: null, approvals: new Map(), liveItems: new Map(),
    toolModels: new Map(), dirty: new Set(), lastAssistantText: '', models: null,
    autoCompactionThreshold: undefined, autoCompactionLatched: false, autoCompactionRetryAt: 0,
    autoCompactionRetryTimer: null, compactionInFlight: null, autoCompactionWindow: undefined,
    goalContinuationTimer: null, pendingGoalKickoff: null, checkpoints: new Map(), checkpointTimer: null,
  };
  return { active, meta };
}

function host(sessions: ReturnType<typeof session>[], threshold?: AppSettings['autoCompactionThreshold']) {
  const settings = { ...defaultSettings(), autoCompactionThreshold: threshold };
  const byId = new Map(sessions.map((entry) => [entry.meta.id, entry]));
  const controller = new SessionCompactionController({
    assertNotControlled: vi.fn(), isControlled: () => false,
    getActive: (id) => byId.get(id)?.active,
    getSession: (id) => byId.get(id)?.meta,
    settings: () => settings, note: vi.fn(), log: vi.fn(),
  });
  return { controller, settings };
}

function compactionEngine(id: string) {
  // Independent count: dispatch adds an unsettled call, a scripted outcome removes it.
  const pending: Deferred<boolean | void>[] = [];
  const entry = session(id, { compact: () => {
    const call = deferred<boolean | void>();
    pending.push(call);
    return call.promise;
  } });
  return { entry, pending };
}

const windowActions = [
  'request 100k', 'request 250k', 'clear', 'accept oldest', 'accept newest', 'reject oldest', 'reject newest',
] as const;
type WindowStep = typeof windowActions[number];
const windowStep = fc.constantFrom(...windowActions);
const rollbackTrace: WindowStep[] = ['request 100k', 'request 250k', 'accept newest', 'reject oldest'];
const lateAckTrace: WindowStep[] = ['request 100k', 'request 250k', 'accept newest', 'accept oldest'];

type WindowCall = { tokens: number | undefined; call: Deferred<void>; status: 'pending' | 'accepted' | 'rejected' };

function nativeWindowEngine() {
  // Keep a dispatch history, independent of the controller's acceptance and rollback bookkeeping.
  const history: WindowCall[] = [];
  const entry = session('native', { setAutoCompactionWindow: (tokens) => {
    const call = deferred<void>();
    history.push({ tokens, call, status: 'pending' });
    return call.promise;
  } });
  const { controller, settings } = host([entry]);
  return {
    async step(action: WindowStep) {
      if (action === 'request 100k' || action === 'request 250k' || action === 'clear') {
        settings.autoCompactionThreshold = action === 'clear' ? undefined : action === 'request 100k' ? '100k' : '250k';
        // Public trigger; runs maybeAutoCompact and the native window sync in production.
        controller.scheduleAuto(entry.meta.id);
      } else {
        const pending = history.filter((request) => request.status === 'pending');
        const request = pending.at(action.endsWith('oldest') ? 0 : -1);
        if (request && action.startsWith('accept')) {
          request.status = 'accepted';
          request.call.resolve(undefined);
        } else if (request) {
          request.status = 'rejected';
          request.call.reject(engineRejection);
        }
      }
      await drain();
    },
    check(label: string) {
      // Replies confirm or reject writes; they don't change the order in which writes were sent.
      const newest = history.filter((request) => request.status !== 'rejected').at(-1);
      expect(entry.active.autoCompactionWindow, label).toBe(newest?.tokens);
    },
    async reportUsage() {
      controller.onUsage(entry.meta, entry.active, entry.meta.usage);
      await drain();
    },
    get requests() { return history.length; },
  };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('L3: compaction exclusivity', () => {
  it('runs at most one compaction per session across manual, automatic and retry requests', async () => {
    const step = fc.tuple(
      fc.constantFrom(...sessionIds),
      fc.constantFrom('manual', 'auto', 'complete', 'no history', 'reject', 'retry timer'),
    );
    await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 24 }), async (steps) => {
      const engines = { a: compactionEngine('a'), b: compactionEngine('b') };
      const { controller } = host([engines.a.entry, engines.b.entry], '100k');
      try {
        for (const [index, [id, action]] of steps.entries()) {
          const { pending } = engines[id];
          if (action === 'manual') {
            // The engine rejection is an input to this safety check, not a test failure.
            void controller.compact(id).catch(() => undefined);
          } else if (action === 'auto') {
            controller.scheduleAuto(id);
          } else if (action === 'retry timer') {
            await vi.advanceTimersByTimeAsync(30_000);
          } else {
            const call = pending.shift();
            if (action === 'reject') call?.reject(engineRejection);
            else call?.resolve(action === 'no history' ? false : undefined);
          }
          await drain();
          for (const sessionId of sessionIds) {
            expect(engines[sessionId].pending.length, `after step ${index}: ${id} ${action}; session ${sessionId}`).toBeLessThanOrEqual(1);
          }
        }
      } finally {
        vi.clearAllTimers();
      }
    }), {
      ...options,
      examples: [[[
        ['a', 'auto'], ['a', 'manual'], ['b', 'manual'], ['a', 'reject'],
        ['a', 'retry timer'], ['a', 'manual'], ['b', 'complete'], ['a', 'complete'],
      ]]],
    });
  });
});

describe('L3: compaction ownership and native window', () => {
  it('records the newest sent window that has not been rejected after each step', async () => {
    await fc.assert(fc.asyncProperty(fc.array(windowStep, { maxLength: 24 }), async (steps) => {
      const engine = nativeWindowEngine();
      for (const [index, action] of steps.entries()) {
        await engine.step(action);
        engine.check(`after step ${index}: ${action}`);
      }
    }), {
      ...options,
      examples: [
        [rollbackTrace],
        [lateAckTrace],
        [['request 100k', 'request 250k', 'reject oldest']],
        [['request 100k', 'request 250k', 'reject oldest', 'reject newest']],
        [['request 100k', 'request 250k', 'request 100k', 'accept newest', 'reject oldest', 'reject oldest']],
      ],
    });
  });

  it('does not roll the accepted window back when an older request fails', async () => {
    const engine = nativeWindowEngine();
    await engine.step('request 100k');
    await engine.reportUsage();
    expect(engine.requests, 'usage must not resend a window while its call is pending').toBe(1);
    for (const action of rollbackTrace.slice(1)) await engine.step(action);
    await engine.reportUsage();
    expect(engine.requests, 'usage must not resend the accepted 250k window').toBe(2);
  });

  it('does not resend the newer window after an older acknowledgement arrives late', async () => {
    const engine = nativeWindowEngine();
    for (const action of lateAckTrace) await engine.step(action);
    await engine.reportUsage();
    expect(engine.requests, 'usage must not resend 250k after a late acknowledgement').toBe(2);
  });
});
