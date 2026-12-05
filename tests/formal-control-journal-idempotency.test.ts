/**
 * L3 formal check (bounded fast-check model, not exhaustive proof): one send intent, identified by
 * its admission window and idempotency key, executes at most once, and its finished receipt never
 * changes across retries, restart or pruning.
 * Not covered: `sessions.create`, execution-phase write failures, real process termination,
 * multi-process writers, grant changes, capacity limits, harness behaviour. Only the admission race
 * overlaps two request calls: there is no barrier-controlled live retry at `accepted`, no multiple
 * retries during one running job, and no arbitrary cross-step overlap.
 */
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
const completionModes = ['succeeded', 'failed', 'interrupted', 'unknown', 'throw before dispatch', 'throw after dispatch'] as const;
const completion = fc.constantFrom(...completionModes);
const step = fc.oneof(
  fc.record({ kind: fc.constantFrom('send', 'race', 'fail write'), ...target, text: fc.constantFrom('alpha', 'beta'), completion }),
  fc.record({ kind: fc.constant('restart'), ...target, text: fc.constantFrom('alpha', 'beta'), pauseAt: fc.constantFrom('dispatched', 'accepted') }),
  fc.record({ kind: fc.constant('rewrite'), ...target }),
  fc.record({ kind: fc.constant('advance'), ms: fc.constantFrom(1, hour, grace - 1, grace), via: fc.constantFrom('transaction', 'reload') }),
  fc.record({ kind: fc.constant('reload') }),
  fc.record({ kind: fc.constant('retry in flight'), ...target, text: fc.constantFrom('alpha', 'beta'), completion: fc.constant('succeeded') }),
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
      const attempts: string[] = [];
      const effects: string[] = [];
      // Each job captures its fixture controls before its first await.
      let nextCompletion: (typeof completionModes)[number] = 'succeeded';
      const executionPause = (at: 'accepted' | 'dispatched') => {
        const reached = Promise.withResolvers<void>();
        const released = Promise.withResolvers<void>();
        return { at, reached: reached.promise, release: () => released.resolve(), hold: () => {
          reached.resolve();
          return released.promise;
        } };
      };
      let pause: ReturnType<typeof executionPause> | undefined;
      const sessions: Pick<SessionManager, 'list' | 'get' | 'runControlled'> = {
        list: () => [meta], get: (id) => id === meta.id ? meta : undefined,
        runControlled: async (_id, { text }, control) => {
          attempts.push(control.operationId);
          const outcome = nextCompletion;
          const hold = pause;
          pause = undefined;
          await control.beforeStart();
          control.startAllowed();
          if (hold?.at === 'accepted') await hold.hold();
          if (outcome === 'throw before dispatch') throw new Error('injected pre-dispatch failure');
          await control.beforeDispatch();
          effects.push(control.operationId);
          if (hold?.at === 'dispatched') await hold.hold();
          if (outcome === 'throw after dispatch') throw new Error('injected post-dispatch failure');
          return { outcome, inputId: control.inputId, runtimeId: 'runtime', turnId: 'turn', outputIds: [`result-${text}`] };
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
      const expectedAttempts: string[] = [];
      const expectedEffects: string[] = [];
      const readDisk = async () => JSON.parse(await fs.readFile(journal.file, 'utf8')) as ControlJournalState;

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
            nextCompletion = action.kind === 'restart' ? 'succeeded' : action.completion;
            const fresh = !prior && !error;
            // A crash barrier is never released: the old worker cannot write again.
            const crash = action.kind === 'restart' && fresh ? executionPause(action.pauseAt) : undefined;
            const inFlight = action.kind === 'retry in flight' && fresh ? executionPause('dispatched') : undefined;
            pause = crash ?? inFlight;
            const replies = await Promise.allSettled(Array.from({ length: calls }, send));
            failWrite = false;
            if (inFlight) {
              try {
                const initial = replies[0];
                if (initial?.status !== 'fulfilled' || initial.value.state !== 'accepted') {
                  throw new Error(`${label}: no accepted receipt for fresh intent`);
                }
                expect(await Promise.race([inFlight.reached.then(() => true), service.settle().then(() => false)]), label).toBe(true);
                const pending = { ...initial.value, state: 'dispatched' };
                expect((await readDisk()).operations.find((op) => op.id === pending.id), `${label}: before in-flight retry`).toEqual(pending);
                expect(await send(), `${label}: in-flight retry`).toEqual(pending);
                expect(attempts, `${label}: retry must not start another run`).toEqual([...expectedAttempts, pending.id]);
                expect(effects, `${label}: retry must not dispatch again`).toEqual([...expectedEffects, pending.id]);
              } finally {
                inFlight.release();
                await service.settle();
              }
            } else if (!crash) await service.settle();
            if (error || (action.kind === 'fail write' && !prior)) {
              for (const reply of replies) expect(reply, label).toMatchObject({ status: 'rejected', reason: { code: error ?? 'storage_unavailable' } });
            } else if (prior) {
              for (const reply of replies) {
                // A replay need not write. If it does and that write fails, it may fail closed.
                if (action.kind === 'fail write' && reply.status === 'rejected') {
                  expect(reply.reason, label).toMatchObject({ code: 'storage_unavailable' });
                } else {
                  expect(reply, label).toEqual({ status: 'fulfilled', value: prior.result });
                }
              }
            } else {
              const admitted = replies.flatMap((reply) => reply.status === 'fulfilled' ? [reply.value] : []);
              expect(admitted, label).toHaveLength(calls);
              const accepted = admitted.find((receipt) => receipt.state === 'accepted');
              if (!accepted) throw new Error(`${label}: no accepted receipt for fresh intent`);
              for (const receipt of admitted) expect(receipt.id, label).toBe(accepted.id);
              if (action.kind === 'restart') {
                if (!crash) throw new Error(`${label}: missing crash barrier for fresh intent`);
                // If execution exits early, fail at the barrier instead of waiting for the test timeout.
                expect(await Promise.race([crash.reached.then(() => true), service.settle().then(() => false)]), label).toBe(true);
                expectedAttempts.push(accepted.id);
                if (action.pauseAt === 'dispatched') expectedEffects.push(accepted.id);
                const pending = { ...accepted, state: action.pauseAt };
                expect((await readDisk()).operations.find((op) => op.id === accepted.id), `${label}: before restart`).toEqual(pending);

                ({ journal, service } = await open());
                await service.settle(); // Only the replacement worker; the old job is still stopped.
                const unknown: ControlOperation = { ...pending, state: 'unknown' };
                expect(await invoke('operations.get', { operationId: accepted.id }), `${label}: restored receipt`).toEqual(unknown);
                expect((await readDisk()).operations.find((op) => op.id === accepted.id), `${label}: persisted after restart`).toEqual(unknown);
                expect(attempts, `${label}: reload must not execute`).toEqual(expectedAttempts);
                expect(effects, `${label}: reload must not dispatch`).toEqual(expectedEffects);
                const replay = await send();
                await service.settle();
                expect(replay, `${label}: identical retry`).toEqual(unknown);
                window.receipts.set(action.key, { text: action.text, result: unknown });
              } else {
                const beforeDispatchFailure = action.completion === 'throw before dispatch';
                const afterDispatchFailure = action.completion === 'throw after dispatch';
                const state = beforeDispatchFailure ? 'failed' : afterDispatchFailure ? 'unknown' : action.completion;
                expectedAttempts.push(accepted.id);
                if (!beforeDispatchFailure) expectedEffects.push(accepted.id);
                const result = await invoke('operations.get', { operationId: accepted.id }) as ControlOperation;
                expect(result, label).toMatchObject({ id: accepted.id, state, admissionWindowId: window.id,
                  idempotencyKey: action.key, sessionId: meta.id });
                const output = beforeDispatchFailure || afterDispatchFailure
                  ? [undefined, undefined, undefined]
                  : ['runtime', 'turn', [`result-${action.text}`]];
                expect([result.runtimeId, result.turnId, result.outputIds], label).toEqual(output);
                // Bind opaque receipt metadata once; never replace the model's finished receipt on replay or reload.
                window.receipts.set(action.key, { text: action.text, result: structuredClone(result) });
              }
            }
          }
        }
        expect(attempts, label).toEqual(expectedAttempts);
        expect(effects, label).toEqual(expectedEffects);
        const expected = windows.filter((window) => now < window.closes + grace)
          .flatMap((window) => [...window.receipts.values()].map(({ result }) => [result.id, result] as const));
        const byId = (ops: ControlOperation[]) => Object.fromEntries(ops.map((op) => [op.id, op]));
        const live = journal.snapshot().operations;
        const disk = (await readDisk()).operations;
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
      { kind: 'race', window: 0, key: 'a', text: 'alpha', completion: 'succeeded' },
      { kind: 'fail write', window: 0, key: 'a', text: 'alpha', completion: 'succeeded' },
      { kind: 'fail write', window: 1, key: 'a', text: 'beta', completion: 'interrupted' },
      { kind: 'send', window: 1, key: 'a', text: 'beta', completion: 'interrupted' },
      { kind: 'advance', ms: hour, via: 'transaction' },
      { kind: 'reload' },
      { kind: 'send', window: 0, key: 'a', text: 'beta', completion: 'succeeded' },
      { kind: 'send', window: 0, key: 'a', text: 'alpha', completion: 'succeeded' },
      { kind: 'advance', ms: grace - 1, via: 'reload' },
      { kind: 'send', window: 0, key: 'a', text: 'alpha', completion: 'succeeded' },
      { kind: 'send', window: 1, key: 'a', text: 'beta', completion: 'succeeded' },
    ]], [[
      { kind: 'send', window: 0, key: 'a', text: 'alpha', completion: 'throw after dispatch' },
      { kind: 'send', window: 0, key: 'b', text: 'alpha', completion: 'throw before dispatch' },
      { kind: 'send', window: 1, key: 'a', text: 'beta', completion: 'failed' },
      { kind: 'send', window: 1, key: 'b', text: 'beta', completion: 'unknown' },
      { kind: 'reload' },
      { kind: 'send', window: 0, key: 'a', text: 'alpha', completion: 'succeeded' },
      { kind: 'send', window: 0, key: 'b', text: 'alpha', completion: 'succeeded' },
      { kind: 'send', window: 1, key: 'a', text: 'beta', completion: 'succeeded' },
      { kind: 'send', window: 1, key: 'b', text: 'beta', completion: 'succeeded' },
    ]], [[
      { kind: 'restart', pauseAt: 'dispatched', window: 0, key: 'a', text: 'alpha' },
      { kind: 'restart', pauseAt: 'accepted', window: 0, key: 'b', text: 'beta' },
      { kind: 'rewrite', window: 0, key: 'a' },
      { kind: 'send', window: 0, key: 'a', text: 'alpha', completion: 'succeeded' },
    ]], [[
      { kind: 'retry in flight', window: 0, key: 'a', text: 'alpha', completion: 'succeeded' },
    ]]],
  });
}, 30_000);
