/**
 * L3 formal check (bounded fast-check model, not exhaustive proof): every approval settles once,
 * only an explicit Allow grants it, and the session is `awaiting` exactly while approvals are
 * unsettled.
 * Not covered: vendor protocols, actual tool execution, overlapping manager calls.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { createAdapter } from '../src/main/harness/registry';
import type { HarnessContext } from '../src/main/harness/types';
import { SessionManager, type SessionManagerDeps } from '../src/main/session-manager';
import { defaultSettings } from '../src/main/settings';
import { SessionStore } from '../src/main/store';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

type Decision = 'allow' | 'deny';
type Approval = { id: string; expected?: Decision; results: string[] };

const command = fc.constantFrom(
  'request', 'request pair', 'allow first', 'allow last', 'deny first', 'deny last',
  'allow unknown', 'stop', 'interrupt', 'send', 'queue',
);

async function withScriptedPi(run: (manager: SessionManager, root: string, getRuntime: () => HarnessContext) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-formal-session-approvals-'));
  const store = new SessionStore(root);
  const settings = defaultSettings();
  let runtime: HarnessContext | undefined;
  vi.mocked(createAdapter).mockImplementation((id, ctx) => {
    runtime = ctx;
    let busy = false;
    return {
      id,
      get busy() { return busy; },
      start: async () => undefined,
      send: async (input) => {
        if (busy && input.mode === 'queue') return;
        busy = true;
        ctx.emit({ type: 'status', status: 'running' });
      },
      // Pi can acknowledge abort before it reports any subsequent status event.
      interrupt: async () => undefined,
      dispose: async () => { busy = false; },
      setModel: async () => undefined,
      setEffort: async () => undefined,
      setPermissionMode: async () => undefined,
    };
  });
  const manager = new SessionManager({
    store,
    settings: { get: () => settings, update: async () => settings } as unknown as SessionManagerDeps['settings'],
    runtime: {} as SessionManagerDeps['runtime'],
    analytics: {
      touchSession: vi.fn(), recordUserMessage: vi.fn(), recordUserInputs: vi.fn(),
    } as unknown as SessionManagerDeps['analytics'],
    getSecret: async () => undefined,
    pushEvent: vi.fn(), pushSessions: vi.fn(), notify: vi.fn(), log: vi.fn(),
  });

  try {
    await store.load();
    await run(manager, root, () => {
      if (!runtime) throw new Error('Scripted runtime did not start');
      return runtime;
    });
  } finally {
    try {
      await manager.stopAll();
      await manager.flushPendingPersists();
    } finally {
      vi.mocked(createAdapter).mockReset();
      await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
}

it('restores running when interrupt denies the last approval in a busy Pi session', async () => {
  await withScriptedPi(async (manager, root, getRuntime) => {
    const { id } = await manager.create({
      config: { harness: 'pi', projectRoot: root, permissionMode: 'ask' },
    });
    await manager.send(id, { text: 'Scripted input', mode: 'steer' });
    const events: string[] = [];
    const unsubscribe = manager.subscribe(({ sessionId, event }) => {
      if (sessionId !== id) return;
      if (event.type === 'item.upsert' && event.item.kind === 'approval' && event.item.decision) {
        events.push(`card:${event.item.decision.optionId}`);
      }
      if (event.type === 'approval.resolved') events.push(`resolved:${event.decision.optionId}`);
      if (event.type === 'status') events.push(`status:${event.status}`);
    });
    try {
      const result = getRuntime().requestApproval({
        kind: 'tool', title: 'Scripted operation',
        options: [{ id: 'allow', label: 'Allow', kind: 'allow' }, { id: 'deny', label: 'Deny', kind: 'deny' }],
      });
      expect(manager.get(id)?.status).toBe('awaiting');
      await manager.interrupt(id);
      expect(events.slice(0, 2)).toEqual(['card:deny', 'resolved:deny']);
      await expect(result).resolves.toMatchObject({ optionId: 'deny' });
      expect(manager.get(id)?.status, 'status after interrupt settled the last approval').toBe('running');
      expect(events).toEqual(['card:deny', 'resolved:deny', 'status:running']);
    } finally {
      unsubscribe();
    }
  });
});

it.each([
  ['user Stop', 'idle'],
  ['harness exit', 'stopped'],
  ['fatal error', 'error'],
] as const)('%s denies pending approvals and preserves the %s status', async (end, status) => {
  await withScriptedPi(async (manager, root, getRuntime) => {
    const { id } = await manager.create({ config: { harness: 'pi', projectRoot: root, permissionMode: 'ask' } });
    await manager.send(id, { text: 'Scripted input' });
    const runtime = getRuntime();
    const result = runtime.requestApproval({
      kind: 'tool', title: 'Scripted operation', options: [{ id: 'deny', label: 'Deny', kind: 'deny' }],
    });
    if (end === 'user Stop') await manager.stop(id);
    else if (end === 'harness exit') runtime.emit({ type: 'status', status: 'stopped' });
    else runtime.emit({ type: 'error', message: 'Scripted fatal error', fatal: true });
    await expect(result).resolves.toMatchObject({ optionId: 'deny' });
    expect(manager.get(id)?.status).toBe(status);
  });
});

it('L3: only explicit Allow grants a pending approval, and awaiting means approvals are pending', async () => {
  await withScriptedPi(async (manager, root, getRuntime) => {
    await fc.assert(fc.asyncProperty(fc.array(command, { maxLength: 24 }), async (steps) => {
      const { id } = await manager.create({
        title: 'Approval lifecycle',
        config: { harness: 'pi', projectRoot: root, permissionMode: 'ask' },
      });
      const requests: string[] = [];
      const resolutions: { id: string; option: string }[] = [];
      const approvals: Approval[] = [];
      let started = false;
      const unsubscribe = manager.subscribe(({ sessionId, event }) => {
        if (sessionId !== id) return;
        if (event.type === 'approval.request') requests.push(event.request.id);
        if (event.type === 'approval.resolved') {
          resolutions.push({ id: event.requestId, option: event.decision.optionId });
        }
      });
      const send = async (mode: 'steer' | 'queue') => {
        await manager.send(id, { text: 'Scripted input', mode });
        started = true;
      };
      const denyPending = () => {
        for (const approval of approvals) approval.expected ??= 'deny';
      };
      const request = () => {
        const promise = getRuntime().requestApproval({
          kind: 'tool', title: 'Scripted operation',
          options: [{ id: 'allow', label: 'Allow', kind: 'allow' }, { id: 'deny', label: 'Deny', kind: 'deny' }],
        });
        expect(requests).toHaveLength(approvals.length + 1);
        const requestId = requests[approvals.length]!;
        expect(approvals.some((approval) => approval.id === requestId)).toBe(false);
        const results: string[] = [];
        approvals.push({ id: requestId, results });
        void promise.then(
          (decision) => { results.push(decision.optionId); },
          () => { results.push('rejected'); },
        );
      };
      const assertModel = async (label: string) => {
        // Drain reactions without awaiting an approval promise: a missing settlement must assert,
        // not hang the property runner.
        await Promise.resolve();
        for (const { id: requestId, expected, results } of approvals) {
          const decision = expected === undefined ? [] : [expected];
          expect(results, `${label}: promise outcome`).toEqual(decision);
          expect(resolutions.filter((r) => r.id === requestId).map((r) => r.option), `${label}: resolution events`).toEqual(decision);
        }
        expect(resolutions.every((r) => approvals.some((a) => a.id === r.id)), `${label}: known resolution IDs`).toBe(true);
        expect(manager.get(id)?.status === 'awaiting', `${label}: awaiting iff an approval is pending`)
          .toBe(approvals.some((approval) => approval.expected === undefined));
      };

      try {
        await send('steer');
        for (const [index, action] of steps.entries()) {
          if (action === 'request' || action === 'request pair') {
            if (started) {
              request();
              if (action === 'request pair') request(); // Both promises outstanding before any response.
            }
          } else if (action === 'stop' || action === 'interrupt') {
            denyPending();
            await manager[action](id);
            if (action === 'stop') started = false;
          } else if (action === 'send' || action === 'queue') {
            if (action === 'send') denyPending();
            await send(action === 'send' ? 'steer' : 'queue');
          } else {
            const option: Decision = action.startsWith('allow') ? 'allow' : 'deny';
            const target = action.endsWith('first') ? approvals[0] : action.endsWith('last') ? approvals.at(-1) : undefined;
            if (target) target.expected ??= option;
            await manager.respondApproval(id, target?.id ?? 'unknown-approval', { optionId: option });
          }
          await assertModel(`step ${index}: ${action}`);
        }
        // Force a terminal outcome for every request left open by the generated commands.
        denyPending();
        await manager.stop(id);
        await assertModel('final stop');
      } finally {
        unsubscribe();
        await manager.stop(id);
        await manager.flushPendingPersists();
      }
    }), {
      numRuns: 64,
      seed: process.env.CI ? 20261201 : undefined,
      examples: [[[
        'request pair', 'deny first', 'allow first', 'allow unknown', 'queue', 'allow last',
        'request pair', 'send', 'allow last', 'stop', 'send', 'request', 'allow last',
      ]]],
    });
  });
}, 15_000);
