/**
 * L3 formal check (bounded fast-check model, not exhaustive proof): every input accepted while the
 * Native session is busy reaches the model exactly once. Steer and Queue each keep their own
 * acceptance order, Steer is dispatched first, and an idle session reports `queued: 0`. An
 * interrupt during follow-up setup leaves that turn's input in history for the next request: it is
 * neither dropped nor retried as its own turn.
 * Not covered: real provider or network failures, real tool execution, restart, compaction.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { NativeAdapter } from '../src/main/harness/native';
import type { StepParams, StepResult } from '../src/main/harness/native/drivers';
import type { HarnessContext } from '../src/main/harness/types';
import { emptyUsage } from '../src/main/models/static-models';
import { RuntimeResolver } from '../src/main/runtime';
import { defaultSettings } from '../src/main/settings';
import { deferred } from '../src/main/util/async';
import type { SessionMeta } from '../src/shared/types';

const driver = vi.hoisted(() => vi.fn<(params: StepParams) => Promise<StepResult>>());
vi.mock('../src/main/harness/native/drivers', async (load) => ({
  ...await load<typeof import('../src/main/harness/native/drivers')>(),
  anthropicStep: driver,
  openaiStep: driver
}));

type Pause = {
  at: 'credentials' | 'instructions' | 'model' | 'persist';
  release: (continueTurn: boolean) => void;
};

async function scriptedSession(cwd: string, { failFollowUpSetup = false } = {}) {
  const settings = defaultSettings();
  const model = { provider: 'local', model: 'scripted' };
  settings.providers = [{ id: model.provider, name: 'Scripted', kind: 'ollama', enabled: true, hasApiKey: false, models: [] }];
  const meta: SessionMeta = {
    id: 'native-l3', cwd, title: 'Native L3', createdAt: 0, updatedAt: 0,
    config: { harness: 'native', projectRoot: cwd, model, permissionMode: 'plan' },
    status: 'idle', harnessRef: {}, queued: 0, usage: emptyUsage()
  };
  let started = false;
  let next = deferred<Pause | null>();
  let callId = 0;
  const requests: string[][] = [];
  let persistedHistory: StepParams['history'] = [];
  const turns: string[] = [];
  const pause = (at: Pause['at']) => {
    const gate = deferred<boolean>();
    next.resolve({ at, release: gate.resolve });
    return gate.promise;
  };
  const ctx: HarnessContext = {
    sessionId: meta.id, sessionDir: cwd, session: () => meta, settings: () => settings,
    runtime: new RuntimeResolver({ appRuntimeDir: cwd, resourcesDir: cwd, appRoot: cwd }, () => settings),
    permissionMode: () => 'plan', effort: () => undefined, ownedMcpIds: () => [], mcpServers: async () => [],
    getApiKey: async () => { await pause('credentials'); return undefined; },
    appInstructions: async () => {
      await pause('instructions');
      if (failFollowUpSetup && turns.length) throw new Error('Scripted setup failure');
      return undefined;
    },
    readJson: async () => null,
    writeJson: async (_name, data) => {
      persistedHistory = structuredClone((data as { messages: StepParams['history'] }).messages);
      if (adapter.busy) await pause('persist');
    },
    updateMeta: (patch) => { Object.assign(meta, patch); },
    updateRef: () => undefined,
    requestApproval: async () => { throw new Error('Scripted step must not need approval'); },
    log: () => undefined,
    emit: (event) => {
      if (event.type === 'item.upsert' && event.item.kind === 'turn') turns.push(event.item.status);
      if (event.type === 'status' && event.status === 'idle' && started) {
        // Observe quiescence after the adapter has had a chance to start a follow-up turn.
        queueMicrotask(() => { if (!adapter.busy) next.resolve(null); });
      }
    }
  };
  const adapter = new NativeAdapter(ctx);
  driver.mockImplementation(async ({ history, signal }) => {
    if (signal.aborted) throw new Error('Aborted before model dispatch');
    // Snapshot at dispatch. Replaying the same history on later requests isn't a new delivery.
    requests.push(history.flatMap((entry) => entry.role === 'user' ? [entry.text] : []));
    const continued = await pause('model');
    if (signal.aborted) throw new Error('Scripted provider acknowledged abort');
    return {
      text: 'Scripted reply', reasoning: '', stopReason: continued ? 'tool_calls' : 'stop',
      // The real adapter handles an unknown tool without executing anything, then takes another step.
      toolCalls: continued ? [{ id: `script-${++callId}`, name: 'scripted_no_tool', args: {} }] : [],
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }
    };
  });
  await adapter.start();
  started = true;
  await adapter.send({ text: 'initial', mode: 'now' });
  return {
    adapter, meta, requests, turns,
    get history() { return persistedHistory; },
    first: next.promise,
    async sendNext() {
      next = deferred<Pause | null>();
      await adapter.send({ text: 'next', mode: 'now' });
      return next.promise;
    },
    advance(current: Pause, continueTurn = false) {
      next = deferred<Pause | null>();
      current.release(continueTurn);
      return next.promise;
    }
  };
}

const command = fc.constantFrom('steer', 'queue', 'advance', 'continue', 'interrupt');
const numRuns = 96;
const maxLength = 12;
const settleBound = 6 * (maxLength + 1);

it('Native delivers a final-step steer without another user send', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'native-delivery-'));
  try {
    const session = await scriptedSession(cwd);
    const { adapter, first, advance, requests, meta, turns } = session;
    let current = await first;
    try {
      while (current && current.at !== 'model') current = await advance(current);
      expect(current?.at).toBe('model');
      await adapter.send({ text: 'late steer', mode: 'steer', transcriptItemId: 'late-steer' });
      current = await advance(current!);
      expect(current?.at).toBe('persist');
      const beforeSteer = session.history;
      expect(beforeSteer.map((entry) => entry.role)).toEqual(['user', 'assistant']);
      for (let i = 0; current && i < settleBound; i++) current = await advance(current);
      expect(current, 'adapter did not reach quiescence').toBeNull();
      expect({ queued: meta.queued, requests }, 'late steer stranded at idle').toEqual({
        queued: 0, requests: [['initial'], ['initial', 'late steer']]
      });
      expect(turns).toEqual(['completed', 'completed']);
      expect(await adapter.rewindToUserMessage('late-steer')).toBe(true);
      expect(session.history).toEqual(beforeSteer);
    } finally {
      await adapter.dispose();
      for (let i = 0; current && i < settleBound; i++) current = await advance(current);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it('Native retains a queued follow-up interrupted during credentials setup without retrying it', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'native-delivery-'));
  const { adapter, first, advance, requests, meta, turns, sendNext } = await scriptedSession(cwd);
  let current = await first;
  try {
    while (current && current.at !== 'model') current = await advance(current);
    expect(current?.at).toBe('model');
    await adapter.send({ text: 'q', mode: 'queue', transcriptItemId: 'q-item' });
    current = await advance(current!);
    for (let i = 0; current && current.at !== 'credentials' && i < settleBound; i++) {
      current = await advance(current);
    }
    expect(current?.at).toBe('credentials');
    await adapter.interrupt();
    for (let i = 0; current && i < settleBound; i++) current = await advance(current);
    expect(current).toBeNull();
    expect({ turns, requests, queued: meta.queued }).toEqual({
      turns: ['completed', 'interrupted'], requests: [['initial']], queued: 0
    });
    current = await sendNext();
    for (let i = 0; current && i < settleBound; i++) current = await advance(current);
    expect(current).toBeNull();
    expect.soft(requests).toEqual([['initial'], ['initial', 'q', 'next']]);
    // Rewind removes q from history, so check it after observing the next request.
    expect(await adapter.rewindToUserMessage('q-item')).toBe(true);
  } finally {
    await adapter.dispose();
    for (let i = 0; current && i < settleBound; i++) current = await advance(current);
    await rm(cwd, { recursive: true, force: true });
  }
});

it('Native reports one failed turn per pending input when follow-up setup keeps failing', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'native-delivery-'));
  const { adapter, first, advance, requests, meta, turns } = await scriptedSession(cwd, { failFollowUpSetup: true });
  let current = await first;
  try {
    while (current && current.at !== 'model') current = await advance(current);
    expect(current?.at).toBe('model');
    await adapter.send({ text: 'q', mode: 'queue' });
    await adapter.send({ text: 's', mode: 'steer' });
    // Even with the fault, credential/instruction gates bound the number of retries.
    for (let i = 0; current && i < 12 && turns.length <= 3; i++) current = await advance(current);
    expect({ turns, requests, queued: meta.queued }).toEqual({
      turns: ['completed', 'failed', 'failed'], requests: [['initial']], queued: 0
    });
    expect(current, 'setup failure kept retrying the same input').toBeNull();
  } finally {
    await adapter.dispose();
    for (let i = 0; current && i < settleBound; i++) current = await advance(current);
    await rm(cwd, { recursive: true, force: true });
  }
});

it('Native does not start another turn after dispose with pending steers and queued inputs', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'native-delivery-'));
  const { adapter, first, advance, requests, turns } = await scriptedSession(cwd);
  let current = await first;
  try {
    while (current && current.at !== 'model') current = await advance(current);
    expect(current?.at).toBe('model');
    await adapter.send({ text: 'q', mode: 'queue' });
    await adapter.send({ text: 's', mode: 'steer' });
    await adapter.dispose();
    for (let i = 0; current && i < settleBound; i++) current = await advance(current);
    expect(current).toBeNull();
    expect(turns).toEqual(['interrupted']);
    expect(requests).toEqual([['initial']]);
  } finally {
    await adapter.dispose();
    for (let i = 0; current && i < settleBound; i++) current = await advance(current);
    await rm(cwd, { recursive: true, force: true });
  }
});

// Steer takes priority at the next step boundary; acceptance order applies within each mode, not globally.
it.each(['completion', 'abort'] as const)('L3: busy inputs reach the model exactly once with steer priority and per-mode FIFO (%s)', async (ending) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'native-delivery-'));
  try {
    await fc.assert(fc.asyncProperty(fc.array(command, { maxLength }), async (commands) => {
      const { adapter, meta, requests, turns, first, advance, sendNext } = await scriptedSession(cwd);
      // Independent ledger of successful admissions; no adapter queue or stored history reads.
      const pending = { steer: [] as string[], queue: [] as string[] };
      const historyPrefix = ['initial'];
      let retainedSinceDispatch = false;
      let checked = 0;
      let completedTurns = 0;
      let interrupted = false;
      let setupOwner: 'steer' | 'queue' | undefined;
      let current = await first;
      const interrupt = async () => {
        await adapter.interrupt();
        if (interrupted) return;
        interrupted = true;
        // Interrupt ends the owner's turn but leaves its input in the next request's history.
        if (setupOwner) {
          historyPrefix.push(pending[setupOwner].shift()!);
          retainedSinceDispatch = true;
        }
      };
      const check = (where: string) => {
        for (const status of turns.slice(completedTurns)) {
          expect(status, `${where}: terminal status of the active turn`).toBe(interrupted ? 'interrupted' : 'completed');
          completedTurns++;
          interrupted = false;
        }
        for (const history of requests.slice(checked)) {
          expect(interrupted, `${where}: model dispatch after interrupt`).toBe(false);
          setupOwner = undefined;
          const request = history.map((text) => text.replace(/^\[steer\] /, ''));
          expect(request.slice(0, historyPrefix.length), `${where}: delivered and retained history`).toEqual(historyPrefix);
          for (const text of request.slice(historyPrefix.length)) {
            const expected = pending.steer.shift() ?? pending.queue.shift();
            expect(text, `${where}: new delivery order or multiplicity`).toBe(expected);
            historyPrefix.push(text);
          }
          retainedSinceDispatch = false;
          checked++;
        }
        if (!current) {
          expect({ undelivered: [...pending.steer, ...pending.queue], queued: meta.queued }, `${where}: quiescent session`)
            .toEqual({ undelivered: [], queued: 0 });
        }
      };
      const step = async (pause: Pause, continueTurn = false) => {
        current = await advance(pause, continueTurn);
        if (current?.at === 'credentials') {
          setupOwner = pending.steer.length ? 'steer' : 'queue';
          expect(pending[setupOwner].length, 'follow-up started without a pending input').toBeGreaterThan(0);
        }
      };
      try {
        expect(current?.at).toBe('credentials');
        if (ending === 'abort') {
          while (current && current.at !== 'model') current = await advance(current);
          expect(current?.at).toBe('model');
          // interrupt() aborts the active request, not admission. send() promises acceptance and
          // native already carries queued follow-ups into a new turn. Assert that same retention
          // for steers; no contract/event reports a dropped input. Hold the abort acknowledgement
          // until a generated command releases the driver so sends can race it deterministically.
          check('initial model dispatch');
          await interrupt();
        }
        check('initial');
        for (const [index, action] of commands.entries()) {
          if (current) {
            if (action === 'steer' || action === 'queue') {
              expect(adapter.busy).toBe(true);
              const text = `${action}-${index}`;
              await adapter.send({ text, mode: action });
              pending[action].push(text);
              expect(requests.length, 'busy send was accepted at a paused boundary, not dispatched').toBe(checked);
            } else if (action === 'interrupt') {
              await interrupt();
            } else {
              await step(current, action === 'continue');
            }
          }
          check(`command ${index}: ${action}`);
        }
        // Require pending work to drain without another send before probing retained history.
        for (let i = 0; current && i < settleBound; i++) {
          const at = current.at;
          await step(current);
          check(`settle after ${at}`);
        }
        expect(current, 'adapter did not reach quiescence within the scripted bound').toBeNull();
        expect(completedTurns).toBeGreaterThan(0);
        if (retainedSinceDispatch) {
          historyPrefix.push('next');
          current = await sendNext();
          for (let i = 0; current && i < settleBound; i++) {
            await step(current);
            check('next direct send');
          }
          expect(current, 'direct send did not reach quiescence').toBeNull();
          expect(retainedSinceDispatch, 'direct send did not dispatch retained history').toBe(false);
        }
      } finally {
        await adapter.dispose();
        for (let i = 0; current && i < settleBound; i++) current = await advance(current);
      }
    }), {
      numRuns,
      seed: process.env.CI ? 20261201 : undefined,
      examples: ending === 'abort'
        ? [[['steer', 'advance']], [['queue', 'advance']]]
        : [
          [['steer', 'advance', 'advance', 'continue', 'steer']],
          // Queue during the initial model step, then Steer during follow-up prompt preparation.
          [['advance', 'advance', 'queue', 'advance', 'advance', 'advance', 'steer']],
          // Stop the first queued follow-up during instructions, leaving the other queue and
          // the newly accepted steer to dispatch in priority order.
          [['advance', 'advance', 'queue', 'queue', 'advance', 'advance', 'advance', 'steer', 'interrupt']],
          [['interrupt']]
        ]
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 15_000);
