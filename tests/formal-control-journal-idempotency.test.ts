import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { expect, it } from 'vitest';
import { ControlJournal, type ControlJournalState } from '../src/main/control/journal';
import { ControlService } from '../src/main/control/service';
import { emptyUsage } from '../src/main/models/static-models';
import type { SessionManager } from '../src/main/session-manager';
import { defaultSettings } from '../src/main/settings';
import { writeJson } from '../src/main/util/fs';
import { CONTROL_SCOPES, type ControlOperation } from '../src/shared/control';
import type { SessionMeta } from '../src/shared/types';

// Contract durations from docs/CONTROL-MCP.md, not the implementation constants.
const hour = 3_600_000;
const grace = 24 * hour;
const target = { window: fc.constantFrom(0, 1), key: fc.constantFrom('a', 'b') };
const step = fc.oneof(
  fc.record({ kind: fc.constantFrom('send', 'race', 'fail write'), ...target, text: fc.constantFrom('alpha', 'beta') }),
  fc.record({ kind: fc.constant('rewrite'), ...target }),
  fc.record({ kind: fc.constant('advance'), ms: fc.constantFrom(1, hour, grace - 1, grace), via: fc.constantFrom('transaction', 'reload') }),
  fc.record({ kind: fc.constant('reload') }),
);

it('L3: a send intent executes at most once and its finished receipt is immutable', async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 24 }), async (steps) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-formal-control-'));
    try {
      let now = 1_000_000;
      let failWrite = false;
      const clock = () => now;
      const principal = { accountId: 'vocs-v1', controllerId: randomUUID(), scopes: [...CONTROL_SCOPES] };
      const settings = defaultSettings();
      settings.folders = [root];
      const meta: SessionMeta = {
        id: 's_formal', title: 'Formal fixture', createdAt: now, updatedAt: now, cwd: root,
        config: { harness: 'native', permissionMode: 'ask', projectRoot: root },
        status: 'idle', harnessRef: {}, usage: emptyUsage(),
      };
      const effects: string[] = [];
      const sessions: Pick<SessionManager, 'list' | 'get' | 'runControlled'> = {
        list: () => [meta], get: (id) => id === meta.id ? meta : undefined,
        runControlled: async (_id, { text }, control) => {
          await control.beforeStart();
          control.startAllowed();
          await control.beforeDispatch();
          effects.push(control.operationId);
          return { outcome: 'succeeded', inputId: control.inputId, runtimeId: 'runtime', turnId: 'turn', outputIds: [`result-${text}`] };
        },
      };
      const open = async () => {
        const journal = new ControlJournal(root, async (file, state) => {
          if (failWrite) throw new Error('injected write failure');
          await writeJson(file, state);
        }, clock);
        await journal.load();
        const service = new ControlService({ journal, sessions: sessions as SessionManager, settings: () => settings, guard: async () => undefined, now: clock });
        return { journal, service };
      };
      let { journal, service } = await open();
      const { instanceId, projects: [project] } = await service.ownerState();
      if (!project) throw new Error('fixture project not enrolled');
      await service.grant({ ...principal, name: 'Formal fixture', projectIds: [project.id], permissionModes: ['ask'], harnesses: ['native'], expiresAt: now + 60 * grace });
      await service.setEnabled(true);
      const invoke = (method: string, params: object) => service.handle({ ...principal, validUntil: now + 30_000 }, { method, params: { instanceId, ...params } });
      const openWindow = async () => {
        const issued = await invoke('windows.create', {}) as { admissionWindowId: string; expiresAt: number };
        expect(issued.expiresAt).toBe(now + hour);
        return { id: issued.admissionWindowId, closes: now + hour, receipts: new Map<string, { text: string; result: ControlOperation }>() };
      };
      const first = await openWindow();
      now++; // The first window can be pruned while the second still has retry evidence.
      const windows = [first, await openWindow()];
      const expectedEffects: string[] = [];

      for (const [index, action] of steps.entries()) {
        const label = `after step ${index}: ${JSON.stringify(action)}`;
        if (action.kind === 'reload') {
          ({ journal, service } = await open());
        } else if (action.kind === 'advance') {
          now += action.ms;
          if (action.via === 'reload') ({ journal, service } = await open());
          else await journal.transaction(() => undefined); // Trigger pruning at the new time.
        } else {
          const window = windows[action.window];
          const retained = now < window.closes + grace;
          const prior = retained ? window.receipts.get(action.key) : undefined;
          if (action.kind === 'rewrite') {
            if (prior) {
              await expect(journal.transaction((state) => {
                const receipt = state.operations.find((op) => op.id === prior.result.id);
                if (!receipt) throw new Error('missing finished receipt');
                receipt.outputIds = ['replacement'];
              }), label).rejects.toMatchObject({ code: 'conflict' });
            }
          } else {
            const send = () => invoke('sessions.send', { projectId: project.id, sessionId: meta.id,
              admissionWindowId: window.id, idempotencyKey: action.key, text: action.text }) as Promise<ControlOperation>;
            const error = prior ? (prior.text === action.text ? undefined : 'conflict') : now >= window.closes ? 'expired' : undefined;
            const calls = action.kind === 'race' ? 2 : 1;
            failWrite = action.kind === 'fail write';
            const replies = await Promise.allSettled(Array.from({ length: calls }, send));
            failWrite = false;
            await service.settle();
            if (error || action.kind === 'fail write') {
              for (const reply of replies) expect(reply, label).toMatchObject({ status: 'rejected', reason: { code: error ?? 'storage_unavailable' } });
            } else if (prior) {
              for (const reply of replies) expect(reply, label).toEqual({ status: 'fulfilled', value: prior.result });
            } else {
              const admitted = replies.flatMap((reply) => reply.status === 'fulfilled' ? [reply.value] : []);
              expect(admitted, label).toHaveLength(calls);
              const accepted = admitted.find((receipt) => receipt.state === 'accepted');
              if (!accepted) throw new Error(`${label}: no accepted receipt for fresh intent`);
              for (const receipt of admitted) expect(receipt.id, label).toBe(accepted.id);
              expectedEffects.push(accepted.id);
              const result = await invoke('operations.get', { operationId: accepted.id }) as ControlOperation;
              expect(result, label).toMatchObject({ id: accepted.id, state: 'succeeded', admissionWindowId: window.id,
                idempotencyKey: action.key, sessionId: meta.id, runtimeId: 'runtime', turnId: 'turn', outputIds: [`result-${action.text}`] });
              // Bind opaque receipt metadata once; never replace the model's finished receipt on replay or reload.
              window.receipts.set(action.key, { text: action.text, result: structuredClone(result) });
            }
          }
        }
        expect(effects, label).toEqual(expectedEffects);
        const expected = windows.filter((window) => now < window.closes + grace)
          .flatMap((window) => [...window.receipts.values()].map(({ result }) => [result.id, result] as const));
        const byId = (ops: ControlOperation[]) => Object.fromEntries(ops.map((op) => [op.id, op]));
        const live = journal.snapshot().operations;
        const disk = (JSON.parse(await fs.readFile(journal.file, 'utf8')) as ControlJournalState).operations;
        for (const operations of [live, disk]) {
          expect(operations, label).toHaveLength(expected.length);
          expect(byId(operations), label).toEqual(Object.fromEntries(expected));
        }
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }), {
    numRuns: 64,
    seed: process.env.CI ? 20261201 : undefined,
    examples: [[[
      { kind: 'race', window: 0, key: 'a', text: 'alpha' },
      { kind: 'fail write', window: 1, key: 'a', text: 'beta' },
      { kind: 'send', window: 1, key: 'a', text: 'beta' },
      { kind: 'advance', ms: hour, via: 'transaction' },
      { kind: 'reload' },
      { kind: 'send', window: 0, key: 'a', text: 'beta' },
      { kind: 'send', window: 0, key: 'a', text: 'alpha' },
      { kind: 'advance', ms: grace - 1, via: 'reload' },
      { kind: 'send', window: 0, key: 'a', text: 'alpha' },
      { kind: 'send', window: 1, key: 'a', text: 'beta' },
    ]]],
  });
}, 30_000);
