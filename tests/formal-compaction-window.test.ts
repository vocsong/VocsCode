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

function nativeWindowEngine() {
  const pending: { tokens: number | undefined; call: Deferred<void> }[] = [];
  // The engine only changes its window on acceptance, in settlement rather than dispatch order.
  let accepted: number | undefined;
  let requests = 0;
  const entry = session('native', { setAutoCompactionWindow: (tokens) => {
    requests++;
    const call = deferred<void>();
    pending.push({ tokens, call });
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
        const [request] = pending.splice(action.endsWith('oldest') ? 0 : -1, 1);
        if (request && action.startsWith('accept')) {
          accepted = request.tokens;
          request.call.resolve(undefined);
        } else {
          request?.call.reject(engineRejection);
        }
      }
      await drain();
    },
    checkWhenSettled(label: string) {
      if (pending.length === 0) expect(entry.active.autoCompactionWindow, label).toBe(accepted);
    },
    async reportUsage() {
      controller.onUsage(entry.meta, entry.active, entry.meta.usage);
      await drain();
    },
    get requests() { return requests; },
  };
}

describe('L3: compaction ownership and native window', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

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

  // Compaction is exclusive per session. Once no window call is in flight, the record must
  // equal the engine's last acceptance (or undefined); overlap and failure cannot roll it back.
  it('records the last accepted engine window whenever no window call is in flight', async () => {
    await fc.assert(fc.asyncProperty(fc.array(windowStep, { maxLength: 24 }), async (steps) => {
      const engine = nativeWindowEngine();
      for (const [index, action] of steps.entries()) {
        await engine.step(action);
        engine.checkWhenSettled(`after step ${index}: ${action}`);
      }
    }), {
      ...options,
      examples: [
        [rollbackTrace],
        [['request 100k', 'request 250k', 'accept newest', 'accept oldest']],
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
});
