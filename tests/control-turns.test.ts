import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PiAdapter } from '../src/main/harness/pi';
import { createAdapter } from '../src/main/harness/registry';
import type { HarnessAdapter, HarnessContext } from '../src/main/harness/types';
import { SessionManager, type SessionManagerDeps } from '../src/main/session-manager';
import { SessionStore } from '../src/main/store';
import { ControlJournal } from '../src/main/control/journal';
import { ControlService } from '../src/main/control/service';
import { CONTROL_SCOPES } from '../src/shared/control';
import { defaultSettings } from '../src/main/settings';
import { emptyUsage } from '../src/main/models/static-models';
import { deferred } from '../src/main/util/async';
import * as persistence from '../src/main/util/fs';
import { writeJson } from '../src/main/util/fs';
import type { CreateSessionRequest, SessionMeta, UserInput } from '../src/shared/types';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

interface Scripted {
  ctx: HarnessContext;
  adapter: HarnessAdapter;
  busy: boolean;
  begin(): void;
  finish(status?: 'completed' | 'failed' | 'interrupted', turnId?: string): void;
}
let runtimes: Scripted[];
let script: (runtime: Scripted, input: UserInput) => Promise<void>;
let start: (runtime: Scripted) => Promise<void>;
let writers: 'quiescent' | 'active' | 'unknown' | undefined;
const dirs: string[] = [];
const managers: SessionManager[] = [];

beforeEach(() => {
  vi.mocked(createAdapter).mockClear();
  runtimes = [];
  writers = 'quiescent';
  start = async () => undefined;
  script = async (runtime) => {
    runtime.begin();
    runtime.ctx.emit({ type: 'item.upsert', item: { id: 'answer', kind: 'assistant', ts: 2, text: 'Done' } });
    runtime.finish();
  };
  vi.mocked(createAdapter).mockImplementation((_id, ctx) => {
    const runtime: Scripted = {
      ctx, adapter: undefined as unknown as HarnessAdapter, busy: false,
      begin() { this.busy = true; ctx.emit({ type: 'status', status: 'running' }); },
      finish(status = 'completed', turnId = 'turn') {
        this.busy = false;
        ctx.emit({ type: 'item.upsert', item: { id: turnId, kind: 'turn', ts: 3, status } });
        ctx.emit({ type: 'status', status: 'idle' });
      },
    };
    runtime.adapter = {
      id: 'native', get busy() { return runtime.busy; },
      workspaceWriterState: () => writers,
      start: vi.fn(async () => { await start(runtime); ctx.emit({ type: 'status', status: 'idle' }); }),
      send: vi.fn(async (input) => script(runtime, input)),
      interrupt: vi.fn(async () => runtime.finish('interrupted')),
      dispose: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined), setEffort: vi.fn(async () => undefined), setPermissionMode: vi.fn(async () => undefined),
      compact: vi.fn(async () => undefined),
    };
    runtimes.push(runtime);
    return runtime.adapter;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const manager of managers.splice(0)) { await manager.stopAll(); await manager.flushPendingPersists(); }
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-controlled-'));
  dirs.push(dir);
  const store = new SessionStore(dir);
  await store.load();
  const settings = { ...defaultSettings(), providers: [], autoCompactionThreshold: undefined };
  const deps: SessionManagerDeps = {
    store, settings: { get: () => settings, update: vi.fn(async () => settings) } as never, runtime: {} as never,
    analytics: { touchSession: vi.fn(), recordToolCall: vi.fn(), recordUsage: vi.fn(), recordTurn: vi.fn(), recordUserMessage: vi.fn(), recordSubagent: vi.fn() } as never,
    getSecret: async () => undefined, pushEvent: vi.fn(), pushSessions: vi.fn(), notify: vi.fn(), log: vi.fn(), disposeWaitMs: 20,
  };
  const manager = new SessionManager(deps);
  managers.push(manager);
  const meta: SessionMeta = {
    id: 'session', title: 'Controlled', createdAt: 1, updatedAt: 1, cwd: dir,
    config: { projectRoot: dir, harness: 'native', permissionMode: 'ask' },
    status: 'idle', harnessRef: {}, usage: emptyUsage(), queued: 0,
  };
  await store.upsert(meta);
  const restart = async () => {
    const restartedStore = new SessionStore(dir);
    await restartedStore.load();
    const restarted = new SessionManager({ ...deps, store: restartedStore });
    managers.push(restarted);
    return { manager: restarted, store: restartedStore };
  };
  return { manager, store, meta, deps, dir, restart };
}

const control = (operationId = 'operation', beforeDispatch: () => Promise<void> = async () => undefined, beforeStart: () => Promise<void> = async () => undefined, startAllowed: () => void = () => undefined) => ({ operationId, inputId: `input_${operationId}`, beforeStart, startAllowed, beforeDispatch });
const run = (manager: SessionManager, operationId = 'operation', beforeDispatch?: () => Promise<void>) => manager.runControlled('session', { text: 'Do the task' }, control(operationId, beforeDispatch));
const pendingTurn = () => { script = async (runtime) => { runtime.begin(); }; };
const dispatched = async () => { await vi.waitFor(() => expect(runtimes.at(-1)?.adapter.send).toHaveBeenCalledTimes(1)); return runtimes.at(-1)!; };

describe('Pi controlled Interrupt', () => {
  it.each(['settled', 'active'] as const)('preserves terminal accounting when execution is %s', async (phase) => {
    const { manager, store, meta, restart, deps } = await fixture();
    await store.upsert({ ...meta, config: { ...meta.config, harness: 'pi' } });
    const prompt = deferred<void>();
    const stats = deferred<() => void>();
    const aborts: (() => void)[] = [];
    const disposed = vi.fn();
    const ready = deferred<(event: object) => void>();
    vi.mocked(createAdapter).mockImplementationOnce((_id, ctx) => {
      const pi = new PiAdapter(ctx);
      // Script only the child/RPC boundary, including successful responses with the original IDs.
      vi.spyOn(pi, 'start').mockImplementation(async () => {
        pi['child'] = { exitCode: 0 } as NonNullable<(typeof pi)['child']>;
        pi['extensionCapabilities'] = new Set(['approvals', 'tools', 'subagents']);
      });
      const dispose = pi.dispose.bind(pi);
      vi.spyOn(pi, 'dispose').mockImplementation(async () => { disposed(); await dispose(); });
      const feed = (event: object) => pi['handleLine'](JSON.stringify(event));
      pi['write'] = (cmd) => {
        const respond = () => feed({ type: 'response', id: cmd.id, command: cmd.type, success: true, data: {} });
        if (cmd.type === 'get_session_stats') stats.resolve(respond);
        else if (cmd.type === 'abort') aborts.push(respond);
        else {
          respond();
          if (cmd.type === 'prompt') prompt.resolve();
        }
      };
      ready.resolve(feed);
      return pi;
    });

    const result = run(manager);
    await vi.waitFor(() => expect(createAdapter).toHaveBeenCalledTimes(1));
    const feed = await ready.promise;
    await Promise.race([prompt.promise, result.then(() => { throw new Error('Pi retired before the prompt ACK'); })]);
    feed({ type: 'agent_start' });
    const settle = (stopReason: 'stop' | 'aborted') => {
      feed({ type: 'message_start', message: { role: 'assistant' } });
      feed({ type: 'message_end', message: { role: 'assistant', stopReason, content: [{ type: 'text', text: 'Old Pi reply' }] } });
      feed({ type: 'agent_settled' });
    };
    if (phase === 'settled') {
      settle('stop');
      // A newer extension run is already on the wire; the matching Interrupt must not send it abort.
      feed({ type: 'agent_start' });
    }
    await expect(manager.interruptControlled(meta.id, 'different')).rejects.toThrow('no longer active');
    expect(aborts).toHaveLength(0);
    let interruptReturned = false;
    const interrupt = manager.interruptControlled(meta.id, 'operation').then(() => { interruptReturned = true; });
    if (phase === 'active') {
      expect(aborts).toHaveLength(1);
      settle('aborted');
    }
    const releaseStats = await stats.promise;
    // Drain the interrupt/retirement microtasks, without relying on the RPC timeout.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect.soft(interruptReturned, 'Interrupt must await terminal accounting').toBe(false);
    expect.soft(disposed, 'no retirement before stats').not.toHaveBeenCalled();
    expect.soft(aborts, 'abort only active execution').toHaveLength(phase === 'active' ? 1 : 0);
    if (interruptReturned) {
      // On the early-return path, let the manager finish fencing the old runtime first.
      await vi.waitFor(() => expect(disposed).toHaveBeenCalledTimes(1));
    }
    releaseStats();
    // When replaying the legacy abort path, model the earlier stats RPC answering first.
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (const ack of aborts) ack();
    await interrupt;
    const receipt = await result;
    const rows = await (await restart()).store.readTranscript(meta.id);
    const turns = rows.filter((item) => item.kind === 'turn');
    expect.soft(rows.filter((item) => item.kind === 'assistant')).toMatchObject([{ text: 'Old Pi reply' }]);
    expect.soft(turns, 'exactly one old terminal row on disk').toMatchObject([{
      id: expect.stringMatching(/^turn_/), status: phase === 'settled' ? 'completed' : 'interrupted',
    }]);
    // Pi lacks writer-quiescence proof. The terminal ID, not public success, is the receipt witness.
    expect.soft(receipt).toMatchObject({ outcome: 'unknown', inputId: 'input_operation', turnId: expect.stringMatching(/^turn_/) });
    expect.soft(receipt.turnId).toBe(turns[0]?.id);
    expect.soft(deps.pushEvent).toHaveBeenCalledWith(expect.objectContaining({
      control: { operationId: 'operation', inputId: receipt.inputId, runtimeId: receipt.runtimeId, turnId: receipt.turnId },
      event: expect.objectContaining({ type: 'item.upsert', item: expect.objectContaining({ kind: 'turn', id: receipt.turnId }) }),
    }));
    await manager.send(meta.id, { text: 'Later desktop turn' });
    await expect(manager.interruptControlled(meta.id, 'operation')).rejects.toThrow('no longer active');
    expect(runtimes[0].adapter.interrupt).not.toHaveBeenCalled();
  });
});

// These exercise the production manager/store boundary, not a second completion implementation.
describe('exclusive controlled turns', () => {
  it.each(['succeeded', 'unknown'] as const)('consumes first-message context after a %s controlled dispatch', async (outcome) => {
    const { manager, meta, store, restart } = await fixture();
    meta.knowledgeDigest = 'Project knowledge.';
    meta.pendingKnowledgeDigest = true;
    await store.upsert(meta);
    if (outcome === 'unknown') script = async () => { throw new Error('No acknowledgement'); };

    expect(await run(manager)).toMatchObject({ outcome });
    expect(runtimes[0].adapter.send).toHaveBeenCalledExactlyOnceWith({
      text: 'Project knowledge.\n\nDo the task', transcriptItemId: 'input_operation'
    });
    const restored = await restart();
    expect(restored.store.get(meta.id)?.pendingKnowledgeDigest).toBeUndefined();
    const items = await restored.manager.transcript(meta.id);
    expect(items.find((item) => item.kind === 'user')).toMatchObject({ text: 'Do the task' });
    expect(items.some((item) => item.kind === 'turn')).toBe(outcome === 'succeeded');
  });
  it('binds synchronous completion to one stable input and persists the exact reply before returning', async () => {
    const { manager, restart, deps } = await fixture();
    const result = await run(manager);
    expect(result).toEqual({ outcome: 'succeeded', inputId: 'input_operation', runtimeId: expect.stringMatching(/^runtime_/), turnId: 'turn', outputIds: ['answer'] });
    expect(runtimes[0].adapter.send).toHaveBeenCalledWith({ text: 'Do the task', transcriptItemId: 'input_operation' });
    const restored = await restart();
    expect((await restored.manager.transcript('session')).map((item) => [item.id, item.kind])).toEqual([
      ['input_operation', 'user'], ['answer', 'assistant'], ['turn', 'turn'],
    ]);
    expect(restored.store.get('session')).toMatchObject({ status: 'idle', queued: 0 });
    expect(deps.pushEvent).toHaveBeenCalledWith(expect.objectContaining({
      control: { operationId: 'operation', inputId: 'input_operation', runtimeId: result.runtimeId, turnId: 'turn' },
      event: expect.objectContaining({ type: 'item.upsert', item: expect.objectContaining({ kind: 'turn' }) }),
    }));
  });

  it('does not turn send acceptance or idle into completion; settles streamed deltas on the bound terminal', async () => {
    const { manager, restart } = await fixture();
    script = async (runtime) => {
      runtime.begin();
      runtime.ctx.emit({ type: 'item.upsert', item: { id: 'stream', kind: 'assistant', ts: 2, text: '', streaming: true } });
    };
    let resolved = false;
    const result = run(manager).then((value) => { resolved = true; return value; });
    const runtime = await dispatched();
    runtime.ctx.emit({ type: 'item.delta', id: 'stream', textDelta: 'A persistent answer', thinkingDelta: 'Thinking' });
    runtime.ctx.emit({ type: 'status', status: 'idle' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(resolved).toBe(false);
    runtime.finish();
    expect(await result).toMatchObject({ outcome: 'succeeded', outputIds: ['stream'] });
    expect((await (await restart()).manager.transcript('session')).find((item) => item.id === 'stream'))
      .toEqual({ id: 'stream', kind: 'assistant', ts: 2, text: 'A persistent answer', thinking: 'Thinking', streaming: false });
  });

  it('reserves before the first await and rejects a competing control, human send, queue, steer and unsafe edits', async () => {
    const { manager, meta } = await fixture();
    const ready = deferred<void>();
    start = async () => ready.promise;
    const result = run(manager);
    expect(manager.activity(meta.id)).toMatchObject({ queued: 1, quiescent: false });
    await expect(run(manager, 'competitor')).rejects.toThrow('busy');
    for (const mode of ['now', 'queue', 'steer'] as const) await expect(manager.send(meta.id, { text: 'intrude', mode })).rejects.toThrow('controlled');
    const original = structuredClone(meta.config);
    for (const mutation of [
      () => manager.setModel(meta.id, { provider: 'new', model: 'new' }),
      () => manager.setEffort(meta.id, 'high'), () => manager.setFastMode(meta.id, false),
      () => manager.setPermissionMode(meta.id, 'full-auto'), () => manager.patch(meta.id, { config: { ...original, permissionMode: 'full-auto' } }),
      () => manager.clearTranscript(meta.id), () => manager.editAndResend(meta.id, 'input_operation', { text: 'replace' }),
      () => manager.goal(meta.id, 'set', { objective: 'continue' }), () => manager.compact(meta.id),
      () => manager.setArchived(meta.id, true), () => manager.moveTo(meta.id, meta.cwd), () => manager.delete(meta.id),
      () => manager.subagentCommand(meta.id, 'child', 'steer', 'continue'),
    ]) await expect(mutation()).rejects.toThrow('controlled');
    expect(meta.config).toEqual(original);
    ready.resolve();
    expect(await result).toMatchObject({ outcome: 'succeeded' });
    expect((await manager.transcript(meta.id)).filter((item) => item.kind === 'user')).toHaveLength(1);
  });

  it('rejects control when a human send entered first and is awaiting the preamble', async () => {
    const { manager, meta, deps } = await fixture();
    meta.pendingAppInstructions = true;
    const preamble = deferred<string>();
    deps.appInstructions = () => preamble.promise;
    const human = manager.send(meta.id, { text: 'human' });
    await expect(run(manager)).rejects.toThrow('busy');
    preamble.resolve('Instructions');
    await human;
    expect(runtimes[0].adapter.send).toHaveBeenCalledTimes(1);
    expect((await manager.transcript(meta.id)).filter((item) => item.kind === 'user').map((item) => item.text)).toEqual(['human']);
  });

  it.each(['queued', 'starting', 'awaiting', 'running', 'goal'] as const)('rejects %s sessions before dispatch', async (state) => {
    const { manager, meta } = await fixture();
    if (state === 'queued') meta.queued = 1;
    else if (state === 'goal') meta.goal = { objective: 'ongoing', status: 'active', createdAt: 1, updatedAt: 1, iterations: 0, maxIterations: 2, autoContinue: true };
    else meta.status = state;
    const beforeDispatch = vi.fn(async () => undefined);
    await expect(run(manager, 'operation', beforeDispatch)).rejects.toThrow();
    expect(beforeDispatch).not.toHaveBeenCalled();
    expect(createAdapter).not.toHaveBeenCalled();
    expect(await manager.transcript(meta.id)).toEqual([]);
  });

  it('waits for compaction/readiness, then rechecks the grant immediately before dispatch', async () => {
    const { manager } = await fixture();
    await manager.send('session', { text: 'human first' });
    const compacted = deferred<void>();
    vi.mocked(runtimes[0].adapter.compact!).mockImplementationOnce(() => compacted.promise);
    const compact = manager.compact('session');
    const beforeDispatch = vi.fn(async () => { expect(runtimes).toHaveLength(2); expect(runtimes[1].adapter.send).not.toHaveBeenCalled(); });
    const result = run(manager, 'operation', beforeDispatch);
    expect(beforeDispatch).not.toHaveBeenCalled();
    compacted.resolve();
    await compact;
    expect(await result).toMatchObject({ outcome: 'succeeded' });
    expect(beforeDispatch).toHaveBeenCalledTimes(1);
  });

  it('rejects activity that starts autonomously while the pre-dispatch hook is awaiting', async () => {
    const { manager } = await fixture();
    const gate = deferred<void>();
    const beforeDispatch = vi.fn(() => gate.promise);
    const result = run(manager, 'operation', beforeDispatch);
    const rejected = expect(result).rejects.toThrow('unproven');
    await vi.waitFor(() => expect(beforeDispatch).toHaveBeenCalledTimes(1));
    runtimes[0].begin();
    gate.resolve();
    await rejected;
    expect(runtimes[0].adapter.send).not.toHaveBeenCalled();
  });

  it('reserves ordinary file preparation before its first filesystem await', async () => {
    const { manager } = await fixture();
    const human = manager.send('session', { text: 'human upload', files: [{ name: 'note.txt', mimeType: 'text/plain', data: Buffer.from('note').toString('base64') }] });
    await expect(run(manager)).rejects.toThrow('busy');
    await human;
    expect(runtimes[0].adapter.send).toHaveBeenCalledTimes(1);
  });

  it('keeps provider history writes following a normalized terminal until send settles', async () => {
    const { manager, store } = await fixture();
    const saved = deferred<void>();
    script = async (runtime) => {
      runtime.begin(); runtime.finish();
      await saved.promise;
      await runtime.ctx.writeJson('provider-history.json', { messages: ['task', 'reply'] });
    };
    let settled = false;
    const result = run(manager).then((value) => { settled = true; return value; });
    await dispatched();
    expect(settled).toBe(false);
    saved.resolve();
    expect(await result).toMatchObject({ outcome: 'succeeded' });
    expect(JSON.parse((await store.readBlob('session', 'provider-history.json'))!)).toEqual({ messages: ['task', 'reply'] });
  });

  it('a rejected grant recheck never sends input and releases admission', async () => {
    const { manager } = await fixture();
    await expect(run(manager, 'operation', async () => { throw new Error('revoked'); })).rejects.toThrow('revoked');
    expect(runtimes[0].adapter.send).not.toHaveBeenCalled();
    expect(await run(manager, 'retry')).toMatchObject({ outcome: 'succeeded' });
  });

  it('a rejected start authorization constructs no runtime, writes no input and releases admission', async () => {
    const { manager } = await fixture();
    const denied = manager.runControlled('session', { text: 'Do the task' }, control('operation', undefined, async () => { throw new Error('excluded configuration'); }));
    await expect(denied).rejects.toThrow('excluded configuration');
    expect(createAdapter).not.toHaveBeenCalled();
    expect((await manager.transcript('session')).filter((item) => item.kind === 'user')).toEqual([]);
    expect(await run(manager, 'retry')).toMatchObject({ outcome: 'succeeded' });
  });

  it('refuses to start a configuration that changed after its start authorization', async () => {
    const { manager } = await fixture();
    const changed = manager.runControlled('session', { text: 'Do the task' }, control('operation', undefined, async () => {
      manager.get('session')!.config.permissionMode = 'full-auto'; // Any path other than the reserved desktop edits.
    }));
    await expect(changed).rejects.toThrow('configuration changed');
    expect(createAdapter).not.toHaveBeenCalled();
  });

  it('interrupts only the exact operation and fences late events before the next ordinary runtime', async () => {
    const { manager } = await fixture();
    pendingTurn();
    const result = run(manager);
    const old = await dispatched();
    await expect(manager.interruptControlled('session', 'different')).rejects.toThrow('no longer active');
    expect(old.adapter.interrupt).not.toHaveBeenCalled();
    await manager.interruptControlled('session', 'operation');
    expect(await result).toMatchObject({ outcome: 'interrupted', turnId: 'turn' });
    await manager.send('session', { text: 'later human' });
    const later = runtimes[1];
    old.ctx.emit({ type: 'item.upsert', item: { id: 'late', kind: 'assistant', ts: 9, text: 'must not land' } });
    old.finish('completed', 'late_turn');
    await expect(manager.interruptControlled('session', 'operation')).rejects.toThrow('no longer active');
    expect(later.adapter.interrupt).not.toHaveBeenCalled();
    expect((await manager.transcript('session')).some((item) => item.id.startsWith('late'))).toBe(false);
    later.finish('completed', 'human_turn');
  });

  it('never binds a retired runtime terminal to a subsequent controlled operation', async () => {
    const { manager } = await fixture();
    const first = await run(manager);
    const old = runtimes[0];
    pendingTurn();
    let settled = false;
    const next = run(manager, 'next').then((value) => { settled = true; return value; });
    await vi.waitFor(() => expect(runtimes).toHaveLength(2));
    const current = await dispatched();
    expect(current).not.toBe(old);
    old.finish('completed', 'late_old_turn');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    current.finish('completed', 'next_turn');
    const result = await next;
    expect(result).toMatchObject({ outcome: 'succeeded', inputId: 'input_next', turnId: 'next_turn', outputIds: [] });
    expect(result.runtimeId).not.toBe(first.runtimeId);
    expect((await manager.transcript('session')).filter((item) => item.kind === 'turn').map((item) => item.id)).toEqual(['turn', 'next_turn']);
  });

  it.each(['interrupt', 'stop'] as const)('keeps human %s available during a controlled turn', async (action) => {
    const { manager, restart } = await fixture();
    script = async (runtime) => {
      runtime.begin();
      runtime.ctx.emit({ type: 'item.upsert', item: { id: 'partial', kind: 'assistant', ts: 2, text: 'Partial', streaming: true } });
    };
    const result = run(manager);
    await dispatched();
    await manager[action]('session');
    expect(await result).toMatchObject({ outcome: action === 'interrupt' ? 'interrupted' : 'unknown' });
    expect((await (await restart()).manager.transcript('session')).find((item) => item.id === 'partial')).toMatchObject({ text: 'Partial', streaming: false });
  });

  it('cancels admission while the durable dispatch hook is waiting, with no later send', async () => {
    const { manager } = await fixture();
    const intent = deferred<void>();
    const beforeDispatch = vi.fn(() => intent.promise);
    const result = run(manager, 'operation', beforeDispatch);
    const rejected = expect(result).rejects.toThrow('canceled');
    await vi.waitFor(() => expect(beforeDispatch).toHaveBeenCalledTimes(1));
    await manager.interruptControlled('session', 'operation');
    intent.resolve();
    await rejected;
    expect(runtimes[0].adapter.send).not.toHaveBeenCalled();
  });

  it.each(['untracked', 'unknown', 'child', 'orphan-child', 'untracked-tool', 'missing-start', 'fatal', 'transport'] as const)('returns unknown instead of certifying %s completion', async (reason) => {
    const { manager } = await fixture();
    if (reason === 'untracked') writers = undefined;
    script = async (runtime) => {
      if (reason !== 'missing-start') runtime.begin();
      if (reason === 'unknown') writers = 'unknown';
      if (reason === 'child') runtime.ctx.emit({ type: 'subagent.run', run: { runId: 'child', agent: 'worker', description: 'running', mode: 'background', status: 'running', startedAt: 1 } });
      if (reason === 'orphan-child') runtime.ctx.emit({ type: 'subagent.run', run: { runId: 'child', agent: 'worker', description: 'unknown start', mode: 'background', status: 'completed', startedAt: 1 } });
      if (reason === 'untracked-tool') runtime.ctx.emit({ type: 'item.upsert', item: { id: 'delegate', kind: 'tool', ts: 2, name: 'Delegate', hint: 'agent', status: 'done' } });
      if (reason === 'fatal') { runtime.ctx.emit({ type: 'error', fatal: true, message: 'crashed' }); return; }
      if (reason === 'transport') throw new Error('send failed after possible acceptance');
      runtime.finish();
    };
    expect(await run(manager)).toMatchObject({ outcome: 'unknown' });
  });

  it('returns a normalized failed turn without confusing it with transport acceptance', async () => {
    const { manager } = await fixture();
    script = async (runtime) => { runtime.begin(); runtime.finish('failed'); };
    expect(await run(manager)).toMatchObject({ outcome: 'failed', turnId: 'turn', outputIds: [] });
  });

  it('rejects retiring runtimes and tracked child activity instead of treating idle as ready', async () => {
    const { manager } = await fixture();
    await manager.send('session', { text: 'human' });
    const runtime = runtimes[0];
    runtime.ctx.emit({ type: 'subagent.run', run: { runId: 'child', agent: 'worker', description: 'running', mode: 'background', status: 'running', startedAt: 1 } });
    await expect(run(manager)).rejects.toThrow('busy');
    runtime.ctx.emit({ type: 'subagent.run', run: { runId: 'child', agent: 'worker', description: 'done', mode: 'background', status: 'completed', startedAt: 1 } });
    const disposal = deferred<void>();
    vi.mocked(runtime.adapter.dispose).mockImplementation(() => disposal.promise);
    await manager.stop('session');
    await expect(run(manager)).rejects.toThrow('busy');
    disposal.resolve();
  });
});

describe('controlled persistence barrier', () => {
  it('holds the result and lease after the terminal event until the actual final append lands', async () => {
    const { manager, store, deps, restart } = await fixture();
    const persisted = deferred<void>();
    const append = store.appendTranscript.bind(store);
    vi.spyOn(store, 'appendTranscript').mockImplementation(async (id, item) => {
      if (item.id === 'answer') await persisted.promise;
      await append(id, item);
    });
    let settled = false;
    const result = run(manager).then((value) => { settled = true; return value; });
    await vi.waitFor(() => expect(deps.pushEvent).toHaveBeenCalledWith(expect.objectContaining({ event: { type: 'item.upsert', item: expect.objectContaining({ kind: 'turn' }) } })));
    expect(settled).toBe(false);
    await expect(manager.send('session', { text: 'race final write' })).rejects.toThrow('controlled');
    persisted.resolve();
    expect(await result).toMatchObject({ outcome: 'succeeded' });
    expect((await (await restart()).manager.transcript('session')).find((item) => item.id === 'answer')).toMatchObject({ text: 'Done' });
  });

  it.each(['answer', 'turn', 'input_operation'] as const)('does not forget a failed %s write even when a subsequent flush succeeds', async (failedId) => {
    const { manager, store } = await fixture();
    const append = store.appendTranscript.bind(store);
    let failed = false;
    vi.spyOn(store, 'appendTranscript').mockImplementation(async (id, item) => {
      if (!failed && item.id === failedId) { failed = true; throw new Error('disk full'); }
      return append(id, item);
    });
    await expect(run(manager)).rejects.toThrow('persistence');
    expect(failed).toBe(true);
    expect(await run(manager, 'recovered')).toMatchObject({ outcome: 'succeeded' });
  });

  it('propagates terminal metadata failure, rather than letting the debounced UI write certify success', async () => {
    const { manager, store } = await fixture();
    let terminal = false;
    script = async (runtime) => { runtime.begin(); runtime.finish(); terminal = true; };
    const upsert = store.upsert.bind(store);
    vi.spyOn(store, 'upsert').mockImplementation(async (meta) => {
      if (terminal) throw new Error('index unavailable');
      return upsert(meta);
    });
    await expect(run(manager)).rejects.toThrow(/index unavailable|persistence failed/);
  });

  it('does not report success when the fsynced terminal snapshot fails after ordinary appends succeeded', async () => {
    const { manager, restart } = await fixture();
    const write = persistence.writeText;
    const atomic = vi.spyOn(persistence, 'writeText').mockImplementation(async (file, text) => {
      if (file.endsWith('transcript.jsonl') && text.includes('"kind":"turn"')) throw new Error('fsync unavailable');
      return write(file, text);
    });
    await expect(run(manager)).rejects.toThrow('fsync unavailable');
    expect(atomic).toHaveBeenCalled();
    atomic.mockRestore();
    const restored = await restart();
    expect((await restored.manager.transcript('session')).filter((item) => item.kind === 'user')).toHaveLength(1);
    expect(await run(restored.manager, 'recovery')).toMatchObject({ outcome: 'succeeded' });
  });
});

describe('correlated controller creation', () => {
  const operationId = '11111111-2222-4333-8444-555555555555';
  it('creates exactly one session concurrently and returns that same durable identity after restart', async () => {
    const { manager, store, dir, restart } = await fixture();
    const req: CreateSessionRequest = { title: 'Created by controller', config: { projectRoot: dir, harness: 'native', permissionMode: 'ask' } };
    const [first, duplicate] = await Promise.all([manager.createControlled(req, operationId, dir), manager.createControlled(req, operationId, dir)]);
    expect(first).toBe(duplicate);
    expect(first.id).toBe('s_control_11111111222243338444555555555555');
    expect(store.list().filter((meta) => meta.controlCreation?.operationId === operationId)).toHaveLength(1);
    const restored = await restart();
    expect((await restored.manager.createControlled(req, operationId, dir)).id).toBe(first.id);
    expect(restored.store.list().filter((meta) => meta.controlCreation?.operationId === operationId)).toHaveLength(1);
    expect(createAdapter).not.toHaveBeenCalled();
    await expect(restored.manager.createControlled({ ...req, title: 'different payload' }, operationId, dir)).rejects.toThrow('conflicts');
  });

  it('recovers an already-created session after ancillary settings persistence failed without another create effect', async () => {
    const { manager, store, dir, deps, restart } = await fixture();
    const req: CreateSessionRequest = { config: { projectRoot: dir, harness: 'native', permissionMode: 'ask' } };
    const digest = vi.fn(async () => 'Project guidance');
    deps.knowledgeDigest = digest;
    vi.mocked(deps.settings.update).mockRejectedValueOnce(new Error('settings unavailable'));
    await expect(manager.createControlled(req, operationId, dir)).rejects.toThrow('settings unavailable');
    const recovered = await manager.createControlled(req, operationId, dir);
    expect(recovered.controlCreation?.operationId).toBe(operationId);
    expect(digest).toHaveBeenCalledTimes(1);
    expect(store.list().filter((meta) => meta.controlCreation)).toHaveLength(1);
    const restored = await restart();
    expect((await restored.manager.createControlled(req, operationId, dir)).id).toBe(recovered.id);
    expect(digest).toHaveBeenCalledTimes(1);
  });

  it('retains failed creation admission when no session was persisted instead of duplicating earlier effects', async () => {
    const { manager, store, dir, deps } = await fixture();
    const req: CreateSessionRequest = { config: { projectRoot: dir, harness: 'native', permissionMode: 'ask' } };
    const digest = vi.fn(async () => 'Project guidance');
    deps.knowledgeDigest = digest;
    vi.spyOn(store, 'upsert').mockRejectedValueOnce(new Error('index write failed'));
    await expect(manager.createControlled(req, operationId, dir)).rejects.toThrow('index write failed');
    await expect(manager.createControlled(req, operationId, dir)).rejects.toThrow('index write failed');
    expect(digest).toHaveBeenCalledTimes(1);
    expect(store.list()).toHaveLength(1);
  });

  it('refuses invalid identities, implicit dispatch and forged ordinary provenance before effects', async () => {
    const { manager, store, dir } = await fixture();
    const req: CreateSessionRequest = { config: { projectRoot: dir, harness: 'native', permissionMode: 'ask' } };
    await expect(manager.createControlled(req, '../invalid', dir)).rejects.toThrow('ID');
    await expect(manager.createControlled({ ...req, initialPrompt: 'run' }, operationId, dir)).rejects.toThrow('initial input');
    await expect(manager.createControlled({ ...req, goal: 'autonomous' }, operationId, dir)).rejects.toThrow('initial input');
    await expect(manager.patch('session', { controlCreation: { operationId, requestHash: 'forged' } })).rejects.toThrow('host-owned');
    expect(store.list()).toHaveLength(1);
  });
});

// The real service, journal and manager together; only the harness adapter is scripted.
describe('controller authorization before privileged effects', () => {
  async function controlled(project: string, deps: SessionManagerDeps, manager: SessionManager, persist = writeJson) {
    const settings = deps.settings.get();
    settings.folders = [project];
    const journalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-control-journal-'));
    dirs.push(journalDir);
    const journal = new ControlJournal(journalDir, persist);
    await journal.load();
    const service = new ControlService({ journal, sessions: manager, settings: () => settings, guard: async () => undefined });
    const state = await service.ownerState();
    const projectId = state.projects[0]!.id;
    const principal = { accountId: 'vocs-v1', controllerId: randomUUID(), scopes: [...CONTROL_SCOPES], validUntil: Date.now() + 30_000 };
    await service.grant({ accountId: principal.accountId, controllerId: principal.controllerId, name: 'Controller', projectIds: [projectId], scopes: [...CONTROL_SCOPES], permissionModes: ['ask'], harnesses: ['native'], expiresAt: Date.now() + 3_600_000 });
    await service.setEnabled(true);
    const window = await service.handle(principal, { method: 'windows.create', params: { instanceId: state.instanceId } }) as { admissionWindowId: string };
    return { settings, journal, service, principal, projectId, intent: { instanceId: state.instanceId, projectId, admissionWindowId: window.admissionWindowId } };
  }

  it('starts no runtime when the owner widens the session mode while the controller send is being admitted', async () => {
    const { manager, deps, dir } = await fixture();
    let pause = false, entered!: () => void, release!: () => void;
    const saving = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const c = await controlled(dir, deps, manager, async (file, value) => {
      if (pause && (value as { operations: Array<{ state: string }> }).operations.some((op) => op.state === 'accepted')) { pause = false; entered(); await gate; }
      await writeJson(file, value);
    });
    pause = true;
    const submitted = c.service.handle(c.principal, { method: 'sessions.send', params: { ...c.intent, sessionId: 'session', idempotencyKey: 'start-race', text: 'Do the task' } });
    try {
      await saving;
      await manager.setPermissionMode('session', 'full-auto');
    } finally { release(); }
    await submitted;
    await c.service.settle();
    expect(createAdapter).not.toHaveBeenCalled();
    expect(c.journal.snapshot().operations.map((op) => op.state)).toEqual(['failed']);
    expect((await manager.transcript('session')).filter((item) => item.kind === 'user')).toEqual([]);
  });

  it('starts no runtime when the grant is revoked while that runtime is being prepared', async () => {
    const { manager, deps, dir } = await fixture();
    const c = await controlled(dir, deps, manager);
    let entered!: () => void, release!: () => void;
    const preparing = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // The last await before the runtime is built: a resumed session's `/goal` driver refresh, which
    // runs when the previous run left advertised harness commands behind.
    manager.get('session')!.harnessCommands = ['compact'];
    vi.spyOn(manager as unknown as { applyGoalDriver(): Promise<boolean> }, 'applyGoalDriver').mockImplementationOnce(async () => { entered(); await gate; return false; });
    await c.service.handle(c.principal, { method: 'sessions.send', params: { ...c.intent, sessionId: 'session', idempotencyKey: 'revoked-while-starting', text: 'Do the task' } });
    try {
      await preparing;
      await c.service.revoke(c.journal.snapshot().grants[0]!.id);
    } finally { release(); }
    await c.service.settle();
    expect(createAdapter).toHaveBeenCalledTimes(1);
    expect(runtimes[0]!.adapter.start).not.toHaveBeenCalled();
    expect(runtimes[0]!.adapter.send).not.toHaveBeenCalled();
    expect(c.journal.snapshot().operations.map((op) => op.state)).toEqual(['failed']);
    // A withdrawn grant is not a harness failure: the owner's session is left as it was.
    await vi.waitFor(() => expect(runtimes[0]!.adapter.dispose).toHaveBeenCalledTimes(1));
    expect(manager.get('session')).toMatchObject({ status: 'idle' });
    expect(manager.get('session')!.lastError).toBeUndefined();
    expect((await manager.transcript('session')).filter((item) => item.kind === 'user' || item.kind === 'info')).toEqual([]);
    await manager.send('session', { text: 'An ordinary desktop turn' });
    await vi.waitFor(() => expect(runtimes.at(-1)!.adapter.send).toHaveBeenCalledTimes(1));
  });

  const git =(cwd: string, args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } }).trim();
  async function repository(dir: string) {
    const repo = path.join(dir, 'repo'), outside = path.join(dir, 'outside');
    await fs.mkdir(repo); await fs.mkdir(outside);
    git(repo, ['init', '-q', '--initial-branch=main']);
    git(repo, ['commit', '-q', '--allow-empty', '-m', 'init']);
    return { repo: await fs.realpath(repo), outside };
  }
  async function createIn(project: string, deps: SessionManagerDeps, manager: SessionManager) {
    const c = await controlled(project, deps, manager);
    c.settings.folderSessionDefaults = { [project]: { harness: 'native', permissionMode: 'ask', useWorktree: true } };
    await c.service.handle(c.principal, { method: 'sessions.create', params: { ...c.intent, idempotencyKey: 'create', title: 'Controlled worktree' } });
    await c.service.settle();
    return c.journal.snapshot().operations[0]!;
  }

  const link = (target: string, at: string) => fs.symlink(target, at, process.platform === 'win32' ? 'junction' : 'dir');
  it.each(['nested project', 'linked .vocs-code', 'linked .vocs-code/worktrees', 'linked worktree as project'] as const)('refuses a worktree whose writes would leave the enrolled project (%s) before any write', async (kind) => {
    const { manager, deps, dir } = await fixture();
    const { repo, outside } = await repository(dir);
    let project = repo;
    const branches = ['main'];
    if (kind === 'nested project') { project = path.join(repo, 'approved'); await fs.mkdir(project); }
    else if (kind === 'linked .vocs-code') await link(outside, path.join(repo, '.vocs-code'));
    else if (kind === 'linked .vocs-code/worktrees') { await fs.mkdir(path.join(repo, '.vocs-code')); await link(outside, path.join(repo, '.vocs-code', 'worktrees')); }
    else {
      // Its branch refs and worktree bookkeeping live in the main repository's git directory.
      git(repo, ['worktree', 'add', '-q', '-b', 'side', path.join(dir, 'linked')]);
      project = await fs.realpath(path.join(dir, 'linked'));
      branches.push('side');
    }
    const worktrees = git(repo, ['worktree', 'list', '--porcelain']).match(/^worktree /gm)!.length;
    const operation = await createIn(project, deps, manager);
    expect(operation.state).toBe('failed');
    expect(operation.sessionId).toBeUndefined();
    expect(git(repo, ['branch', '--format=%(refname:short)']).split(/\r?\n/).sort()).toEqual(branches);
    expect(git(repo, ['worktree', 'list', '--porcelain']).match(/^worktree /gm)).toHaveLength(worktrees);
    expect(await fs.readdir(outside)).toEqual([]);
    if (kind === 'nested project') await expect(fs.stat(path.join(repo, '.vocs-code'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(manager.list().filter((meta) => meta.controlCreation)).toEqual([]);
  });

  it('creates a plain session in the project when the remembered worktree default has no repository to use', async () => {
    const { manager, deps, dir } = await fixture();
    await fs.mkdir(path.join(dir, 'plain'));
    const project = await fs.realpath(path.join(dir, 'plain'));
    const operation = await createIn(project, deps, manager);
    expect(operation.state).toBe('succeeded');
    const session = manager.get(operation.sessionId!)!;
    expect(await fs.realpath(session.cwd)).toBe(project);
    expect(session.config.useWorktree).toBe(false);
    expect(session.worktreeBranch).toBeUndefined();
  });

  it('still creates a remembered-default worktree inside an enrolled repository root', async () => {
    const { manager, deps, dir } = await fixture();
    const { repo } = await repository(dir);
    const operation = await createIn(repo, deps, manager);
    expect(operation.state).toBe('succeeded');
    const session = manager.get(operation.sessionId!)!;
    expect(path.relative(path.join(repo, '.vocs-code', 'worktrees'), await fs.realpath(session.cwd))).not.toMatch(/^\.\./);
    expect(session.worktreeBranch).toMatch(/^vocscode\//);
  });
});
