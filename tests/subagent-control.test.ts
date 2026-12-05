/**
 * Desktop Stop/Steer for one subagent run: the app must reach the child through the adapter's
 * acknowledged control, never by sending the parent a slash-command message.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAdapter } from '../src/main/harness/registry';
import type { HarnessAdapter, HarnessContext } from '../src/main/harness/types';
import { SessionManager, type SessionManagerDeps } from '../src/main/session-manager';
import { SessionStore } from '../src/main/store';
import { defaultSettings } from '../src/main/settings';
import { emptyUsage } from '../src/main/models/static-models';
import type { SessionMeta } from '../src/shared/types';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

type ControlFn = NonNullable<HarnessAdapter['controlSubagent']>;
let adapter: HarnessAdapter & { send: ReturnType<typeof vi.fn>; controlSubagent: ReturnType<typeof vi.fn<ControlFn>> };
let harnessCtx: HarnessContext;
const dirs: string[] = [];
const managers: SessionManager[] = [];

beforeEach(() => {
  vi.mocked(createAdapter).mockReset();
  vi.mocked(createAdapter).mockImplementation((_id, ctx) => {
    harnessCtx = ctx;
    adapter = {
      id: 'pi', busy: false,
      start: vi.fn(async () => { ctx.emit({ type: 'status', status: 'idle' }); }),
      send: vi.fn(async () => {
        ctx.emit({ type: 'status', status: 'running' });
        ctx.emit({ type: 'item.upsert', item: { id: 'turn', kind: 'turn', ts: 3, status: 'completed' } });
        ctx.emit({ type: 'status', status: 'idle' });
      }),
      interrupt: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined), setEffort: vi.fn(async () => undefined), setPermissionMode: vi.fn(async () => undefined),
      controlSubagent: vi.fn<ControlFn>(async () => undefined),
    };
    return adapter;
  });
});

afterEach(async () => {
  for (const manager of managers.splice(0)) { await manager.stopAll(); await manager.flushPendingPersists(); }
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function runningPiSession() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-subagent-control-'));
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
    id: 'session', title: 'Pi with subagents', createdAt: 1, updatedAt: 1, cwd: dir,
    config: { projectRoot: dir, harness: 'pi', permissionMode: 'ask' },
    status: 'idle', harnessRef: {}, usage: emptyUsage(), queued: 0,
  };
  await store.upsert(meta);
  await manager.send(meta.id, { text: 'Start a background review' });
  await vi.waitFor(() => expect(adapter.send).toHaveBeenCalledTimes(1));
  return { manager, meta };
}

describe('desktop subagent Stop and Steer', () => {
  it('steers the child through the acknowledged control and never messages the parent', async () => {
    const { manager, meta } = await runningPiSession();
    expect(await manager.subagentCommand(meta.id, 'agent_1', 'steer', '  focus on tests  ')).toEqual({ ok: true });
    expect(adapter.controlSubagent).toHaveBeenCalledWith('agent_1', 'steer', 'focus on tests');
    expect(adapter.send).toHaveBeenCalledTimes(1);
    expect((await manager.transcript(meta.id)).filter((item) => item.kind === 'user').map((item) => item.text)).toEqual(['Start a background review']);
  });

  it('reports a child that did not accept the control instead of claiming it was sent', async () => {
    const { manager, meta } = await runningPiSession();
    adapter.controlSubagent.mockRejectedValueOnce(new Error('Subagent is no longer running.'));
    expect(await manager.subagentCommand(meta.id, 'agent_1', 'stop')).toEqual({ ok: false, error: 'Subagent is no longer running.' });
    expect(adapter.controlSubagent).toHaveBeenCalledWith('agent_1', 'stop', undefined);
    expect(adapter.send).toHaveBeenCalledTimes(1);
  });

  it('refuses when the running adapter has no per-run control', async () => {
    const { manager, meta } = await runningPiSession();
    delete (adapter as Partial<HarnessAdapter>).controlSubagent;
    expect(await manager.subagentCommand(meta.id, 'agent_1', 'steer', 'focus')).toMatchObject({ ok: false, error: expect.stringContaining('not available') });
    expect(adapter.send).toHaveBeenCalledTimes(1);
  });

  it('denies the stopped run’s pending approval cards, and only those', async () => {
    const { manager, meta } = await runningPiSession();
    const draft = (subagentRunId?: string) => ({ kind: 'command' as const, title: 'pi wants to run a command', command: 'echo hi', options: [{ id: 'allow', label: 'Allow', kind: 'allow' as const }, { id: 'deny', label: 'Deny', kind: 'deny' as const }], ...(subagentRunId ? { subagentRunId } : {}) });
    const decided: Record<string, string> = {};
    const ask = (key: string, runId?: string) => void harnessCtx.requestApproval(draft(runId)).then((d) => { decided[key] = `${d.optionId}:${d.note ?? ''}`; });
    ask('stopped', 'agent_1');
    ask('sibling', 'agent_2');
    ask('parent');

    expect(await manager.subagentCommand(meta.id, 'agent_1', 'steer', 'keep going')).toEqual({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(decided).toEqual({});

    expect(await manager.subagentCommand(meta.id, 'agent_1', 'stop')).toEqual({ ok: true });
    await vi.waitFor(() => expect(decided).toEqual({ stopped: 'deny:Subagent stopped' }));
    const cards = (await manager.transcript(meta.id)).filter((item) => item.kind === 'approval');
    expect(cards.filter((item) => item.kind === 'approval' && item.decision).map((item) => item.kind === 'approval' && item.request.subagentRunId)).toEqual(['agent_1']);

    adapter.controlSubagent.mockRejectedValueOnce(new Error('Subagent is no longer running.'));
    expect(await manager.subagentCommand(meta.id, 'agent_2', 'stop')).toMatchObject({ ok: false });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(Object.keys(decided)).toEqual(['stopped']);
  });
});
