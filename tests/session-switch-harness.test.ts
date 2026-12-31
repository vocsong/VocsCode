/**
 * Session lifecycle + persistence tests for in-place harness switching (`SessionManager.switchHarness`).
 * Uses real SessionManager + real SessionStore on disk with scripted adapters.
 */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnalyticsStore } from '../src/main/analytics';
import { CodexUsageTracker } from '../src/main/harness/codex-usage';
import { PiUsageAndFastMode } from '../src/main/harness/pi-usage';
import { SearchIndex } from '../src/main/search';
import { SessionManager } from '../src/main/session-manager';
import { defaultSettings, type SettingsStore } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import { deferred } from '../src/main/util/async';
import type { HarnessAdapter, HarnessContext } from '../src/main/harness/types';
import type { RuntimeResolver } from '../src/main/runtime';
import type { HarnessId, SessionMeta, UserInput } from '../src/shared/types';

interface FakeAdapterRecord {
  id: HarnessId;
  ctx: HarnessContext;
  started: boolean;
  disposed: boolean;
  busy: boolean;
  writerState?: 'active' | 'unknown' | 'quiescent';
  beforeDispose?: () => Promise<void>;
  sent: UserInput[];
}

const adapterState = vi.hoisted(() => ({
  created: [] as FakeAdapterRecord[],
  nextBusy: false
}));

vi.mock('../src/main/harness/registry', () => ({
  createAdapter: (id: HarnessId, ctx: HarnessContext): HarnessAdapter => {
    const rec: FakeAdapterRecord = { id, ctx, started: false, disposed: false, busy: false, sent: [] };
    adapterState.created.push(rec);
    return {
      id,
      get busy() { return rec.busy; },
      workspaceWriterState: () => rec.writerState,
      start: async () => {
        rec.started = true;
        ctx.updateRef(id === 'claude' ? { claudeSessionId: 'claude_live_1' } : id === 'antigravity' ? { acpSessionId: 'acp_live_1' } : { nativeHistory: true });
      },
      send: async (input: UserInput) => {
        rec.sent.push(input);
        if (adapterState.nextBusy) {
          rec.busy = true;
          ctx.emit({ type: 'status', status: 'running' });
          return;
        }
        ctx.emit({ type: 'item.upsert', item: { id: `a_${rec.sent.length}`, kind: 'assistant', ts: Date.now(), text: `reply from ${id}` } });
        ctx.emit({ type: 'item.upsert', item: { id: `turn_${rec.sent.length}`, kind: 'turn', ts: Date.now(), status: 'completed', durationMs: 250, costUsd: 0.1 } });
        ctx.emit({ type: 'status', status: 'idle' });
      },
      interrupt: async () => undefined,
      setModel: async () => undefined,
      setEffort: async () => undefined,
      setPermissionMode: async () => undefined,
      dispose: async () => {
        await rec.beforeDispose?.();
        rec.disposed = true;
        rec.busy = false;
      }
    };
  }
}));

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  adapterState.created.length = 0;
  adapterState.nextBusy = false;
  for (const fn of cleanups.splice(0)) await fn().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

async function rig(userData?: string, opts: { disposeWaitMs?: number } = {}) {
  const dir = userData ?? await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-switch-harness-'));
  if (!userData) tempDirs.push(dir);
  const store = new SessionStore(dir);
  await store.load();
  const analytics = new AnalyticsStore(dir, { log: () => undefined });
  await analytics.load(store.list());
  const settings = defaultSettings();
  settings.defaultModelByHarness.claude = { provider: 'anthropic', model: 'claude-sonnet-4-5' };
  settings.defaultModelByHarness.antigravity = { provider: 'antigravity', model: 'gemini-3-pro' };
  settings.defaultModelByHarness.native = { provider: 'openai', model: 'gpt-5' };
  settings.defaultModelByHarness.cursor = { provider: 'cursor', model: 'auto' };
  const events: unknown[] = [];
  const pushed: SessionMeta[][] = [];
  const manager = new SessionManager({
    store,
    settings: { get: () => settings, update: async () => settings } as unknown as SettingsStore,
    runtime: undefined as unknown as RuntimeResolver,
    analytics,
    getSecret: async () => undefined,
    pushEvent: (env) => events.push(env),
    pushSessions: (list) => pushed.push(list),
    notify: () => undefined,
    log: () => undefined,
    appInstructions: async () => 'Always keep tests green.',
    ...(opts.disposeWaitMs !== undefined ? { disposeWaitMs: opts.disposeWaitMs } : {})
  });
  cleanups.push(async () => {
    await manager.stopAll();
    await manager.flushPendingPersists();
    await analytics.close();
  });
  return { dir, store, analytics, settings, manager, events, pushed };
}

describe('SessionManager.switchHarness', () => {
  it('opens, reads and searches a chat saved by the retired Native loop, and says why it cannot continue', async () => {
    const { dir, store, manager } = await rig();
    const { id } = await manager.create({ config: { harness: 'claude', projectRoot: '/repo', permissionMode: 'ask' } });
    const row = store.get(id)!;
    await store.upsert({ ...row, config: { ...row.config, harness: 'native' }, harnessRef: { nativeHistory: true } });
    await store.appendTranscript(id, { kind: 'user', id: 'u1', text: 'where is the walrus parser', ts: 1 });
    await store.appendTranscript(id, { kind: 'assistant', id: 'a1', text: 'In parser.ts', ts: 2 });
    await manager.flushPendingPersists();

    // A restart: a new store reads what is on disk.
    const reopened = new SessionStore(dir);
    expect((await reopened.load()).find((meta) => meta.id === id)?.config.harness).toBe('native');
    expect((await reopened.readTranscript(id)).map((item) => item.id)).toEqual(['u1', 'a1']);
    const index = new SearchIndex(dir, { store: reopened, log: () => undefined });
    try {
      await index.init();
      await expect.poll(async () => (await index.search({ q: 'walrus' })).results.map((hit) => hit.itemId), { timeout: 10_000 }).toEqual(['u1']);
    } finally {
      await index.close();
    }
    await expect(manager.send(id, { text: 'continue' })).rejects.toThrow('Native loop is retired. Choose another harness to continue.');
    expect(await store.readTranscript(id)).toHaveLength(2);
  });

  it('keeps retired Native history read-only until an explicit text handoff, never inheriting Full access', async () => {
    const { manager, store } = await rig();
    const config = { harness: 'native', projectRoot: '/repo', permissionMode: 'full-auto', appendSystemPrompt: 'old secret rule' } as const;
    await expect(manager.create({ config })).rejects.toThrow(/retired/);
    const row = await manager.create({ config: { ...config, harness: 'claude' } });
    const id = row.id;
    row.config = config;
    row.harnessRef = { nativeHistory: true };
    await store.upsert(row);
    await store.writeNativeHistory(id, { messages: [], boundaries: {} });
    await store.appendTranscript(id, { kind: 'user', id: 'original', text: 'previous message', ts: 1 });
    await expect(manager.send(id, { text: 'do not save' })).rejects.toThrow(/retired/);
    await expect(manager.fork(id)).rejects.toThrow(/retired/);
    expect(manager.routineState(id)).toBe('unsupported');
    expect(await store.readTranscript(id)).toHaveLength(1);
    const switched = await manager.switchHarness(id, 'freehand');
    expect(switched.config.permissionMode).toBe('ask');
    expect(switched.config.appendSystemPrompt).toBeUndefined();
    expect(switched.harnessRef).toEqual({});
    expect(switched.pendingForkContext).toBe(true);
    expect(await store.readNativeHistory(id)).not.toBeNull();
    expect(adapterState.created).toHaveLength(0);
    await expect(manager.switchHarness(id, 'native')).rejects.toThrow(/retired/);
    await manager.send(id, { text: 'continue' });
    expect(adapterState.created[0]?.sent[0]?.text).toContain('previous message');
  });
  it('keeps legacy Exec replies after a crash and a harness switch', async () => {
    const { store, manager } = await rig();
    const { id } = await manager.create({ config: { harness: 'codex-exec', projectRoot: '/repo', permissionMode: 'auto' } });
    // No turn footer was written before the next user prompt.
    for (const n of [1, 2]) {
      await store.appendTranscript(id, { id: 'u' + n, kind: 'user', ts: n * 10, text: 'question ' + n });
      await store.appendTranscript(id, { id: 'item_0', kind: 'assistant', ts: 11, text: 'answer ' + n });
    }
    const before = await store.readTranscript(id);
    expect(before.map(row => row.kind)).toEqual(['user', 'assistant', 'user', 'assistant']);
    await manager.switchHarness(id, 'claude');
    expect((await store.readTranscript(id)).slice(0, 4)).toEqual(before);
    expect((await store.readTranscriptPage(id, {})).items.slice(0, 4)).toEqual(before);
  });

  it('switches an active session in place, preserves its worktree, fences the old adapter, clears stale harness commands, and hands over context once', async () => {
    const { store, manager } = await rig();
    const s = await manager.create({
      config: { harness: 'claude', projectRoot: '/repo', permissionMode: 'ask', model: { provider: 'anthropic', model: 'claude-opus-5' }, fastMode: true }
    });
    // Simulate a worktree-owned session that has run one turn and accumulated usage/context/commands.
    s.cwd = '/repo/.vocs-code/worktrees/feat-x';
    s.worktreeBranch = 'vocscode/feat-x';
    s.harnessCommands = ['review', 'goal'];
    s.harnessCommandList = [{ name: 'review', description: 'Review PR', kind: 'command' }];
    s.lastError = 'stale non-fatal error';
    s.usage = { inputTokens: 4_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0.42, turns: 1, contextTokens: 120_000, contextWindow: 200_000 };
    await store.upsert(s);

    await manager.send(s.id, { text: 'implement the rate limiter' });
    expect(adapterState.created).toHaveLength(1);
    const oldAdapter = adapterState.created[0]!;
    expect(manager.get(s.id)!.harnessRef.claudeSessionId).toBe('claude_live_1');

    const switched = await manager.switchHarness(s.id, 'antigravity');

    expect(oldAdapter.disposed).toBe(true);
    expect(switched.id).toBe(s.id);
    expect(switched.cwd).toBe('/repo/.vocs-code/worktrees/feat-x');
    expect(switched.worktreeBranch).toBe('vocscode/feat-x');
    expect(switched.config.harness).toBe('antigravity');
    expect(switched.config.model).toEqual({ provider: 'antigravity', model: 'gemini-3-pro' });
    expect(switched.config.fastMode).toBe(false);
    expect(switched.fastModeStatus).toEqual({ state: 'off' });
    expect(switched.harnessRef).toEqual({});
    expect(switched.harnessCommands).toBeUndefined();
    expect(switched.harnessCommandList).toBeUndefined();
    expect(switched.lastError).toBeUndefined();
    expect(switched.pendingForkContext).toBe(true);
    expect(switched.pendingAppInstructions).toBe(true);
    // Cumulative spend stays; stale context-window meter from Claude is cleared.
    expect(switched.usage.costUsd).toBe(0.42);
    expect(switched.usage.turns).toBe(1);
    expect(switched.usage.contextTokens).toBeUndefined();
    expect(switched.usage.contextWindow).toBeUndefined();

    // Late events from the fenced old adapter must be ignored.
    oldAdapter.ctx.emit({ type: 'error', message: 'late claude error', fatal: true });
    expect(manager.get(s.id)!.status).toBe('idle');

    // Transcript contains the switch info divider.
    const items = await store.readTranscript(s.id);
    expect(items.some((i) => i.kind === 'info' && i.text.includes('Switched harness from Claude Agent SDK to Google Antigravity in the same workspace.'))).toBe(true);

    // Next message starts the new adapter and delivers the switch handoff exactly once.
    await manager.send(s.id, { text: 'finish the tests' });
    expect(adapterState.created).toHaveLength(2);
    const newAdapter = adapterState.created[1]!;
    expect(newAdapter.id).toBe('antigravity');
    expect(newAdapter.sent).toHaveLength(1);
    expect(newAdapter.sent[0]!.text).toContain('Handoff from Claude Agent SDK to Google Antigravity');
    expect(newAdapter.sent[0]!.text).toContain('switched harnesses in place in the same workspace');
    expect(newAdapter.sent[0]!.text).toContain('implement the rate limiter');
    expect(newAdapter.sent[0]!.text).toContain('Always keep tests green.');
    expect(newAdapter.sent[0]!.text.endsWith('finish the tests')).toBe(true);
    expect(manager.get(s.id)!.pendingForkContext).toBeUndefined();

    await manager.send(s.id, { text: 'second follow-up' });
    expect(newAdapter.sent[1]!.text).toBe('second follow-up');
  });

  it('counts a harness as live only from adapter startup through retirement', async () => {
    const { manager } = await rig();
    const { id } = await manager.create({ config: { harness: 'codex-exec', projectRoot: '/repo', permissionMode: 'plan' } });
    const shared = ['codex', 'codex-exec'] as const;
    expect(manager.hasLiveHarness(shared)).toBe(false);
    await manager.send(id, { text: 'original prompt' });
    expect(manager.hasLiveHarness(shared)).toBe(true);
    expect(manager.hasLiveHarness(['pi'])).toBe(false);

    const disposing = deferred<void>();
    const finishStop = deferred<void>();
    adapterState.created[0]!.beforeDispose = async () => {
      disposing.resolve();
      await finishStop.promise;
    };
    const stopping = manager.stop(id);
    try {
      await disposing.promise;
      expect(manager.hasLiveHarness(shared)).toBe(true);
      expect(manager.hasLiveHarness(['pi'])).toBe(false);
    } finally {
      finishStop.resolve();
      await stopping;
    }
    expect(manager.hasLiveHarness(shared)).toBe(false);
  });

  it('reserves admission before Stop and sends the first retry only to the new harness', async () => {
    const { store, manager } = await rig();
    const { id } = await manager.create({ config: { harness: 'claude', projectRoot: '/repo', permissionMode: 'ask' } });
    await manager.send(id, { text: 'original prompt' });
    const old = adapterState.created[0]!;
    const disposing = deferred<void>();
    const finishStop = deferred<void>();
    old.beforeDispose = async () => {
      disposing.resolve();
      await finishStop.promise;
    };

    const switching = manager.switchHarness(id, 'antigravity');
    try {
      // This call runs before even a microtask, while ordinary Stop may still expose the old adapter.
      await expect(manager.send(id, { text: 'retry me' })).rejects.toThrow(/harness switch/);
      await disposing.promise;
      const denied = /harness switch/;
      const beforeStart = vi.fn(async () => undefined);
      await Promise.all([
        expect(manager.send(id, { text: 'retry me', mode: 'queue' })).rejects.toThrow(denied),
        expect(manager.setArchived(id, true)).rejects.toThrow(denied),
        expect(manager.setPermissionMode(id, 'plan')).rejects.toThrow(denied),
        expect(manager.setModel(id, { provider: 'anthropic', model: 'other' })).rejects.toThrow(denied),
        expect(manager.setFastMode(id, false)).rejects.toThrow(denied),
        expect(manager.switchHarness(id, 'claude')).rejects.toThrow(denied),
        expect(manager.switchHarness(id, 'freehand')).rejects.toThrow(denied),
        expect(manager.discardPendingHandoff(id)).rejects.toThrow(denied),
        expect(manager.fork(id)).rejects.toThrow(denied),
        expect(manager.runControlled(id, { text: 'controlled attempt' }, {
          operationId: 'operation', inputId: 'input', beforeStart, startAllowed: () => undefined, beforeDispatch: beforeStart
        })).rejects.toThrow(denied)
      ]);
      expect(beforeStart).not.toHaveBeenCalled();
      expect(adapterState.created.map(({ id }) => id)).toEqual(['claude']);
      expect(old.sent.map(({ text }) => text)).toEqual(['original prompt']);
    } finally {
      finishStop.resolve();
      await switching;
    }

    await manager.send(id, { text: 'retry me' });
    expect(old.disposed).toBe(true);
    expect(old.sent).toHaveLength(1);
    expect(adapterState.created.map(({ id }) => id)).toEqual(['claude', 'antigravity']);
    const sent = adapterState.created[1]!.sent;
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('Handoff from Claude Agent SDK to Google Antigravity');
    expect(sent[0]!.text).toContain('original prompt');
    expect(sent[0]!.text.endsWith('retry me')).toBe(true);
    const userMessages = (await store.readTranscript(id)).filter((item) => item.kind === 'user');
    expect(userMessages.map(({ text }) => text)).toEqual(['original prompt', 'retry me']);
  });

  it('switches an empty session without queuing a handoff preamble', async () => {
    const { manager } = await rig();
    const s = await manager.create({ config: { harness: 'claude', projectRoot: '/repo', permissionMode: 'ask' } });
    const switched = await manager.switchHarness(s.id, 'pi');
    expect(switched.config.harness).toBe('pi');
    expect(switched.pendingForkContext).toBeUndefined();

    await manager.send(s.id, { text: 'hello' });
    expect(adapterState.created[0]!.sent[0]!.text).toBe('hello');
  });

  it('tightens permissions to the closest stricter tier, pauses active goals for Antigravity, and clears error status', async () => {
    const { store, manager } = await rig();
    const s = await manager.create({ config: { harness: 'claude', projectRoot: '/repo', permissionMode: 'ask' } });
    s.status = 'error';
    s.lastError = 'usage limit reached';
    s.goal = { objective: 'ship feature', status: 'active', createdAt: 1, updatedAt: 1, iterations: 1, maxIterations: 5, autoContinue: true };
    await store.upsert(s);

    const onAntigravity = await manager.switchHarness(s.id, 'antigravity');
    expect(onAntigravity.status).toBe('idle');
    expect(onAntigravity.lastError).toBeUndefined();
    expect(onAntigravity.goal?.status).toBe('paused');

    // Switching from ask -> cursor must clamp to plan (cursor does not offer ask).
    const onCursor = await manager.switchHarness(s.id, 'cursor');
    expect(onCursor.config.permissionMode).toBe('plan');
  });

  it('keeps an archived Native transcript inert after restart', async () => {
    const { store, manager, dir } = await rig();
    const row = await manager.create({ config: { harness: 'pi', projectRoot: '/repo', permissionMode: 'ask' } });
    row.config.harness = 'native';
    row.archived = true;
    await store.upsert(row);
    await store.appendTranscript(row.id, { kind: 'user', id: 'old', ts: 1, text: 'old text' });
    const reopened = await rig(dir);
    await expect(reopened.manager.switchHarness(row.id, 'freehand')).rejects.toThrow(/Restore/);
    expect(await reopened.store.readTranscript(row.id)).toMatchObject([{ text: 'old text' }]);
    expect(adapterState.created).toHaveLength(0);
  });

  it('serializes explicit history cleanup behind a pending history write', async () => {
    const { store, manager } = await rig();
    const { id } = await manager.create({ config: { harness: 'pi', projectRoot: '/repo', permissionMode: 'ask' } });
    await manager.send(id, { text: 'first turn' });
    const old = adapterState.created[0]!;
    await manager.stop(id);

    const file = path.join(store.sessionDir(id), 'native-history.json');
    const writing = deferred<void>();
    const finishWrite = deferred<void>();
    const clearing = deferred<void>();
    const rename = fs.rename.bind(fs);
    const clear = store.clearNativeHistory.bind(store);
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === file) {
        writing.resolve();
        await finishWrite.promise;
      }
      await rename(from, to);
    });
    const clearSpy = vi.spyOn(store, 'clearNativeHistory').mockImplementation((sessionId) => {
      const removed = clear(sessionId);
      clearing.resolve();
      return removed;
    });
    const rmSpy = vi.spyOn(fs, 'rm');
    const pendingWrite = old.ctx.writeJson('native-history.json', { messages: ['old'] });
    let switching: Promise<void> | undefined;
    try {
      await writing.promise;
      switching = store.clearNativeHistory(id);
      await clearing.promise;
      expect.soft(rmSpy).not.toHaveBeenCalledWith(file, { force: true });
    } finally {
      finishWrite.resolve();
      try { await Promise.all([pendingWrite, switching]); }
      finally { renameSpy.mockRestore(); clearSpy.mockRestore(); rmSpy.mockRestore(); }
    }
    expect(await store.readNativeHistory(id)).toBeNull();
  });

  it('retains native history if committing the switch away fails', async () => {
    const { store, manager } = await rig();
    const row = await manager.create({ config: { harness: 'pi', projectRoot: '/repo', permissionMode: 'ask' } });
    row.config.harness = 'native';
    await store.upsert(row);
    const { id } = row;
    const history = { version: 2, messages: [{ role: 'user', content: 'old' }], boundaries: {} };
    await store.writeNativeHistory(id, history);
    const spy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk full'));
    try {
      await expect(manager.switchHarness(id, 'claude')).rejects.toThrow('disk full');
    } finally {
      spy.mockRestore();
    }
    expect(manager.get(id)!.config.harness).toBe('native');
    expect(await store.readNativeHistory(id)).toEqual(history);

    await manager.switchHarness(id, 'claude');
    expect(await store.readNativeHistory(id)).toEqual(history);
  });

  it('never re-enters Native or tries to delete retained history after further switches', async () => {
    const { store, manager } = await rig();
    const { id } = await manager.create({ config: { harness: 'pi', projectRoot: '/repo', permissionMode: 'ask' } });
    await manager.send(id, { text: 'first turn' });
    const old = adapterState.created[0]!;
    await manager.stop(id);
    await store.writeNativeHistory(id, { version: 2, messages: [{ role: 'user', content: 'stale' }], boundaries: {} });

    const cleanup = vi.spyOn(store, 'clearNativeHistory').mockRejectedValue(new Error('history locked'));
    try {
      await manager.switchHarness(id, 'claude');
      // A runtime stopped before the switch must also lose the right to update or write.
      old.ctx.updateRef({ nativeHistory: true });
      old.ctx.emit({ type: 'error', message: 'late native error', fatal: true });
      expect(manager.get(id)!.harnessRef).toEqual({});
      expect(manager.get(id)!.status).toBe('idle');
      await expect(manager.switchHarness(id, 'native')).rejects.toThrow(/retired/);
      expect(cleanup).not.toHaveBeenCalled();
      expect(manager.get(id)!.config.harness).toBe('claude');
      expect(await store.readNativeHistory(id)).not.toBeNull();
      expect(adapterState.created).toEqual([old]);
    } finally {
      cleanup.mockRestore();
    }

    await manager.switchHarness(id, 'freehand');
    expect(await store.readNativeHistory(id)).not.toBeNull();
    await manager.send(id, { text: 'continue' });
    expect(adapterState.created.map(({ id }) => id)).toEqual(['pi', 'freehand']);
    expect(adapterState.created[1]!.sent).toHaveLength(1);
  });

  it('refuses switching while busy, ongoing background work is active, workspace writers are active, or archived', async () => {
    const { manager } = await rig();
    const busySession = await manager.create({ config: { harness: 'claude', projectRoot: '/repo', permissionMode: 'ask' } });
    adapterState.nextBusy = true;
    await manager.send(busySession.id, { text: 'still running' });
    await expect(manager.switchHarness(busySession.id, 'antigravity')).rejects.toThrow(/Wait for the current turn/);
    expect(manager.get(busySession.id)!.config.harness).toBe('claude');
    await manager.stop(busySession.id);

    adapterState.nextBusy = false;
    const ongoingSession = await manager.create({ config: { harness: 'claude', projectRoot: '/repo', permissionMode: 'ask' } });
    await manager.send(ongoingSession.id, { text: 'kick off background task' });
    adapterState.created.at(-1)!.ctx.emit({
      type: 'ongoing',
      source: 'tasks',
      items: [{ id: 'bg_1', kind: 'task', label: 'Build watcher', startedAt: Date.now() }]
    });
    await expect(manager.switchHarness(ongoingSession.id, 'antigravity')).rejects.toThrow(/Wait for the current turn/);
    adapterState.created.at(-1)!.ctx.emit({ type: 'ongoing', source: 'tasks', items: [] });

    adapterState.created.at(-1)!.writerState = 'active';
    await expect(manager.switchHarness(ongoingSession.id, 'antigravity')).rejects.toThrow(/Wait for the current turn/);
    adapterState.created.at(-1)!.writerState = 'quiescent';
    await manager.switchHarness(ongoingSession.id, 'antigravity');
    expect(manager.get(ongoingSession.id)!.config.harness).toBe('antigravity');

    const archivedSession = await manager.create({ config: { harness: 'claude', projectRoot: '/repo', permissionMode: 'ask' } });
    await manager.setArchived(archivedSession.id, true);
    await expect(manager.switchHarness(archivedSession.id, 'antigravity')).rejects.toThrow(/Restore this session/);
  });

  it('blocks sends during a failing index commit and leaves the previous handoff intact on disk', async () => {
    const { dir, manager } = await rig();
    const { id } = await manager.create({ config: { harness: 'claude', projectRoot: '/repo', permissionMode: 'ask' } });
    await manager.send(id, { text: 'initial work' });
    await manager.switchHarness(id, 'antigravity');
    await manager.flushPendingPersists();

    const persisting = deferred<void>();
    const failPersist = deferred<void>();
    const rename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === path.join(dir, 'sessions.json')) {
        persisting.resolve();
        await failPersist.promise;
        throw new Error('disk full');
      }
      await rename(from, to);
    });
    const switching = manager.switchHarness(id, 'cursor');
    const rejected = expect(switching).rejects.toThrow('disk full');
    const admitted = deferred<string>();
    const unsubscribe = manager.subscribe(({ sessionId, event }) => {
      if (sessionId === id && event.type === 'item.upsert' && event.item.kind === 'user') admitted.resolve('admitted');
    });
    let attempt: Promise<string> | undefined;
    try {
      await persisting.promise;
      // A wrongly admitted send may itself wait on index persistence; witness its transcript
      // event rather than deadlocking the test by waiting on that send before releasing the disk.
      attempt = manager.send(id, { text: 'during persist' }).then(() => 'sent', (error: Error) => error.message);
      expect.soft(await Promise.race([attempt, admitted.promise])).toMatch(/harness switch/);
      expect.soft(adapterState.created.map(({ id }) => id)).toEqual(['claude']);
      expect.soft(manager.get(id)!.config.harness).toBe('antigravity');
    } finally {
      failPersist.resolve();
      unsubscribe();
      try { await rejected; } finally { spy.mockRestore(); }
      await attempt;
    }

    expect(manager.get(id)!.config.harness).toBe('antigravity');
    expect(manager.get(id)!.pendingForkContext).toBe(true);
    const onDisk = new SessionStore(dir);
    await onDisk.load();
    expect(onDisk.get(id)!.config.harness).toBe('antigravity');
    expect(onDisk.get(id)!.pendingForkContext).toBe(true);
    await manager.send(id, { text: 'retry after disk failure' });
    expect(adapterState.created.map(({ id }) => id)).toEqual(['claude', 'antigravity']);
    const sent = adapterState.created[1]!.sent;
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('Handoff from Claude Agent SDK to Google Antigravity');
    expect(sent[0]!.text).toContain('initial work');
    expect(sent[0]!.text).not.toContain('during persist');
    expect(sent[0]!.text.endsWith('retry after disk failure')).toBe(true);
  });

  it('persists the switched harness and pending handoff across a restart', async () => {
    const first = await rig();
    const s = await first.manager.create({ config: { harness: 'claude', projectRoot: '/repo', permissionMode: 'ask' } });
    await first.manager.send(s.id, { text: 'built the parser' });
    await first.manager.switchHarness(s.id, 'antigravity');
    await first.manager.flushPendingPersists();

    // Cold restart from the same userData directory.
    adapterState.created.length = 0;
    const second = await rig(first.dir);
    const reloaded = second.manager.get(s.id)!;
    expect(reloaded.config.harness).toBe('antigravity');
    expect(reloaded.pendingForkContext).toBe(true);
    expect(reloaded.harnessRef).toEqual({});

    await second.manager.send(s.id, { text: 'now add unit tests' });
    expect(adapterState.created).toHaveLength(1);
    expect(adapterState.created[0]!.id).toBe('antigravity');
    expect(adapterState.created[0]!.sent[0]!.text).toContain('built the parser');
    expect(adapterState.created[0]!.sent[0]!.text.endsWith('now add unit tests')).toBe(true);
  });

  it('keeps the old harness selected across retries when disposal rejects, times out then rejects, or leaves writers non-quiescent', async () => {
    const { dir, manager } = await rig(undefined, { disposeWaitMs: 30 });
    // 1. Hung disposal times out, then resolves cleanly -> retry succeeds.
    const s1 = await manager.create({ config: { harness: 'claude', projectRoot: '/repo', permissionMode: 'ask' } });
    await manager.send(s1.id, { text: 'turn 1' });
    const slowDispose = deferred<void>();
    adapterState.created[0]!.beforeDispose = () => slowDispose.promise;

    await expect(manager.switchHarness(s1.id, 'antigravity')).rejects.toThrow(/disposal did not complete cleanly/);
    expect(manager.get(s1.id)!.config.harness).toBe('claude');
    const onDisk1 = new SessionStore(dir);
    await onDisk1.load();
    expect(onDisk1.get(s1.id)!.config.harness).toBe('claude');

    slowDispose.resolve();
    await new Promise((r) => setTimeout(r, 20));
    const recovered = await manager.switchHarness(s1.id, 'antigravity');
    expect(recovered.config.harness).toBe('antigravity');

    // 2. Rejecting dispose() must stay blocked on immediate retry too, until an explicit Stop acknowledges it.
    const s2 = await manager.create({ config: { harness: 'claude', projectRoot: '/repo', permissionMode: 'ask' } });
    await manager.send(s2.id, { text: 'turn 2' });
    adapterState.created.at(-1)!.beforeDispose = async () => { throw new Error('EPERM kill failed'); };
    await expect(manager.switchHarness(s2.id, 'freehand')).rejects.toThrow(/disposal did not complete cleanly/);
    await expect(manager.switchHarness(s2.id, 'freehand')).rejects.toThrow(/disposal did not complete cleanly/);
    expect(manager.get(s2.id)!.config.harness).toBe('claude');
    const onDisk2 = new SessionStore(dir);
    await onDisk2.load();
    expect(onDisk2.get(s2.id)!.config.harness).toBe('claude');

    // Explicit Stop acknowledges the unproven disposal when nothing is still retiring.
    await manager.stop(s2.id);
    const acked = await manager.switchHarness(s2.id, 'freehand');
    expect(acked.config.harness).toBe('freehand');

    // 3. Hung disposal that later rejects after timeout must stay blocked on retry.
    const s3 = await manager.create({ config: { harness: 'claude', projectRoot: '/repo', permissionMode: 'ask' } });
    await manager.send(s3.id, { text: 'turn 3' });
    const slowFail = deferred<void>();
    adapterState.created.at(-1)!.beforeDispose = () => slowFail.promise;
    await expect(manager.switchHarness(s3.id, 'freehand')).rejects.toThrow(/disposal did not complete cleanly/);
    slowFail.reject(new Error('late EPERM'));
    await new Promise((r) => setTimeout(r, 20));
    await expect(manager.switchHarness(s3.id, 'freehand')).rejects.toThrow(/disposal did not complete cleanly/);
    expect(manager.get(s3.id)!.config.harness).toBe('claude');

    // 4. Non-quiescent workspace writers after dispose() must stay blocked across retries.
    const s4 = await manager.create({ config: { harness: 'claude', projectRoot: '/repo', permissionMode: 'ask' } });
    await manager.send(s4.id, { text: 'turn 4' });
    const rec4 = adapterState.created.at(-1)!;
    rec4.beforeDispose = async () => { rec4.writerState = 'unknown'; };
    await expect(manager.switchHarness(s4.id, 'freehand')).rejects.toThrow(/disposal did not complete cleanly/);
    await expect(manager.switchHarness(s4.id, 'freehand')).rejects.toThrow(/disposal did not complete cleanly/);
    expect(manager.get(s4.id)!.config.harness).toBe('claude');
  });

  it('allows discarding a pending handoff cleanly across restart and blocks concurrent sends during commit', async () => {
    const first = await rig();
    const s = await first.manager.create({ config: { harness: 'claude', projectRoot: '/repo', permissionMode: 'ask' } });
    await first.manager.send(s.id, { text: 'secret earlier prompt' });
    await first.manager.switchHarness(s.id, 'pi');
    expect(first.manager.get(s.id)!.pendingForkContext).toBe(true);

    // Pause index commit during discardPendingHandoff to verify concurrent send is refused.
    const committing = deferred<void>();
    const releaseCommit = deferred<void>();
    const rename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === path.join(first.dir, 'sessions.json')) {
        committing.resolve();
        await releaseCommit.promise;
      }
      await rename(from, to);
    });
    const discarding = first.manager.discardPendingHandoff(s.id);
    try {
      await committing.promise;
      await expect(first.manager.send(s.id, { text: 'racing send' })).rejects.toThrow(/harness switch/);
    } finally {
      releaseCommit.resolve();
      spy.mockRestore();
    }
    const discarded = await discarding;
    expect(discarded.pendingForkContext).toBeUndefined();
    expect(discarded.pendingForkContextAlternate).toBeUndefined();
    // Transcript stays intact locally and notes the choice.
    const items = await first.store.readTranscript(s.id);
    expect(items.some((i) => i.kind === 'user' && i.text === 'secret earlier prompt')).toBe(true);
    expect(items.some((i) => i.kind === 'info' && i.text.includes('Continuing without sending prior chat context'))).toBe(true);

    // Cold restart keeps pendingForkContext cleared and sends no handoff text.
    adapterState.created.length = 0;
    const second = await rig(first.dir);
    expect(second.manager.get(s.id)!.pendingForkContext).toBeUndefined();
    await second.manager.send(s.id, { text: 'fresh prompt' });
    expect(adapterState.created).toHaveLength(1);
    expect(adapterState.created[0]!.sent[0]!.text).toBe('fresh prompt');
  });

  it('validates ACP agent presets, names both presets on ACP-to-ACP switches, and refuses empty presets', async () => {
    const { manager, store, settings } = await rig();
    settings.acpAgents = [
      { id: 'dsh', name: 'DeepSeek Harness', description: 'DeepSeek', command: 'dsh', args: ['--profile', 'acp'] },
      { id: 'gemini-cli', name: 'Gemini CLI', description: 'Gemini', command: 'gemini', args: ['--acp'] }
    ];
    const s = await manager.create({ config: { harness: 'claude', projectRoot: '/repo', permissionMode: 'ask' } });

    await expect(manager.switchHarness(s.id, 'acp', { acpAgent: 'does-not-exist' })).rejects.toThrow(/Unknown ACP agent preset/);
    expect(manager.get(s.id)!.config.harness).toBe('claude');

    const toGemini = await manager.switchHarness(s.id, 'acp', { acpAgent: 'gemini-cli' });
    expect(toGemini.config.harness).toBe('acp');
    expect(toGemini.config.acpAgent).toBe('gemini-cli');

    const toDsh = await manager.switchHarness(s.id, 'acp', { acpAgent: 'dsh' });
    expect(toDsh.config.harness).toBe('acp');
    expect(toDsh.config.acpAgent).toBe('dsh');
    const items = await store.readTranscript(s.id);
    expect(items.some((i) => i.kind === 'info' && i.text.includes('ACP (Gemini CLI) to ACP (DeepSeek Harness)'))).toBe(true);

    settings.acpAgents = [];
    await expect(manager.switchHarness(s.id, 'acp')).rejects.toThrow(/No ACP agent preset configured/);
  });

  it('adds fresh-thread Codex and Pi usage on top of prior harness totals via beginProcess', () => {
    // Switching from Claude (50k in, 5k out, $2.00) to Codex fresh thread (1k in, 200 out):
    // without beginProcess(), 1k < 50k would be silently dropped to 0 tokens and $0.
    const prior = { inputTokens: 50_000, outputTokens: 5_000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 2.0, turns: 2 };
    const codexEmitted: unknown[] = [];
    const codex = new CodexUsageTracker(prior, {
      emit: (ev) => codexEmitted.push(ev),
      warn: () => undefined,
      pricingContext: () => ({
        fastMode: false,
        serviceTier: 'default',
        model: 'gpt-5',
        provider: 'openai',
        models: [{ id: 'gpt-5', provider: 'openai', displayName: 'GPT-5', inputCostPerMillion: 2, outputCostPerMillion: 10 }]
      })
    });
    codex.beginProcess();
    codex.beginTurn();
    codex.applyNotification({
      tokenUsage: {
        total: { inputTokens: 1_000, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 200, reasoningOutputTokens: 0, totalTokens: 1_200 },
        last: { totalTokens: 1_200 },
        modelContextWindow: 200_000
      }
    });
    const codexFinished = codex.finishTurn();
    expect(codexFinished.totals.inputTokens).toBe(51_000);
    expect(codexFinished.totals.outputTokens).toBe(5_200);
    expect(codexFinished.totals.costUsd).toBeCloseTo(2.004);
    expect(codexEmitted).toHaveLength(1);

    // Switching from Claude ($2.00) to a fresh Pi session: streamed usage + unstreamed subagent stats must neither drop nor double count.
    const piEmitted: unknown[] = [];
    const pi = new PiUsageAndFastMode(prior, {
      emit: (ev) => piEmitted.push(ev),
      updateMeta: () => undefined,
      info: () => undefined
    });
    pi.beginProcess();
    pi.beginTurn();
    pi.onAssistantStart('anthropic', 'claude-sonnet-4-5');
    pi.reportUsage({ input: 500, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.15 } }, true);
    // Session stats include the streamed turn ($0.15) plus $0.05 unstreamed subagent cost ($0.20 total).
    pi.applySessionStats({ tokens: { input: 600, output: 120, cacheRead: 0, cacheWrite: 0 }, cost: 0.20 });
    const piFinished = pi.finishTurn(undefined);
    expect(piFinished.turnCost).toBeCloseTo(0.20);
    expect(piFinished.turnUsage?.inputTokens).toBe(600);
    expect(piFinished.turnUsage?.outputTokens).toBe(120);
    expect(piEmitted.length).toBeGreaterThanOrEqual(1);
  });
});
