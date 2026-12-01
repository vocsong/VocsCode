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

async function scriptedSession(cwd: string) {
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
    appInstructions: async () => { await pause('instructions'); return undefined; },
    readJson: async () => null,
    writeJson: async () => { if (adapter.busy) await pause('persist'); },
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
    requests.push(history.flatMap((entry) => entry.role === 'user' ? [entry.text.replace(/^\[steer\] /, '')] : []));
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
    first: next.promise,
    advance(current: Pause, continueTurn = false) {
      next = deferred<Pause | null>();
      current.release(continueTurn);
      return next.promise;
    }
  };
}

const command = fc.constantFrom('steer', 'queue', 'advance', 'continue');
const numRuns = 96;
const maxLength = 12;

it.each(['completion', 'abort'] as const)('L3: busy inputs reach the model exactly once and in acceptance order (%s)', async (ending) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'native-delivery-'));
  try {
    await fc.assert(fc.asyncProperty(fc.array(command, { maxLength }), async (commands) => {
      const { adapter, meta, requests, turns, first, advance } = await scriptedSession(cwd);
      // Independent ledger of successful admissions; no adapter queue or stored history reads.
      const accepted = ['initial'];
      let checked = 0;
      let delivered = 0;
      let current = await first;
      const check = (where: string) => {
        for (const request of requests.slice(checked)) {
          expect(request, `${where}: history order or multiplicity`).toEqual(accepted.slice(0, request.length));
          expect(request.length, `${where}: model history lost an already delivered input`).toBeGreaterThanOrEqual(delivered);
          delivered = request.length;
          checked++;
        }
        if (!current) {
          expect({ undelivered: accepted.slice(delivered), queued: meta.queued }, `${where}: quiescent session`)
            .toEqual({ undelivered: [], queued: 0 });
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
          await adapter.interrupt();
        }
        check('initial');
        for (const [index, action] of commands.entries()) {
          if (current) {
            if (action === 'steer' || action === 'queue') {
              expect(adapter.busy).toBe(true);
              const text = `${action}-${index}`;
              await adapter.send({ text, mode: action });
              accepted.push(text);
            } else {
              current = await advance(current, action === 'continue');
            }
          }
          check(`command ${index}: ${action}`);
        }
        // No new user input is supplied just to rescue an accepted follow-up.
        for (let i = 0; current && i <= 4 * maxLength + 4; i++) {
          const at = current.at;
          current = await advance(current);
          check(`settle after ${at}`);
        }
        expect(current, 'adapter did not reach quiescence within the scripted bound').toBeNull();
        expect(turns[0]).toBe(ending === 'abort' ? 'interrupted' : 'completed');
      } finally {
        await adapter.dispose();
        for (let i = 0; current && i <= 4 * maxLength + 4; i++) current = await advance(current);
      }
    }), {
      numRuns,
      seed: process.env.CI ? 20261201 : undefined,
      examples: ending === 'abort'
        ? [[['queue', 'advance']]]
        : [[['steer', 'advance', 'advance', 'continue', 'steer']]]
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 15_000);
