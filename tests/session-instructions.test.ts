/** Session instructions must reach engines without an append-system-prompt API, exactly once. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppInstructions, BUILTIN_APP_PROMPT } from '../src/main/app-instructions';
import type { HarnessAdapter, HarnessContext } from '../src/main/harness/types';
import { sessionAppendPrompt } from '../src/main/harness/system-prompt';
import { SessionManager, type SessionManagerDeps } from '../src/main/session-manager';
import { defaultSettings } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import type { HarnessId, HarnessRef, UserInput } from '../src/shared/types';

const script = vi.hoisted(() => ({
  sent: [] as UserInput[],
  starts: [] as HarnessRef[],
  contexts: [] as HarnessContext[],
  failSend: false,
  turns: 0,
  disposals: 0
}));
vi.mock('../src/main/harness/registry', () => ({
  createAdapter: (id: HarnessId, ctx: HarnessContext): HarnessAdapter => {
    script.contexts.push(ctx);
    return {
      id,
      busy: false,
      start: async () => { script.starts.push({ ...ctx.session().harnessRef }); },
      send: async (input) => {
        script.sent.push(input);
        if (script.failSend) {
          script.failSend = false;
          throw new Error('injected send failure');
        }
        const turn = ++script.turns;
        ctx.emit({ type: 'status', status: 'running' });
        if (id === 'codex') ctx.updateRef({ codexThreadId: 'fixture-thread' });
        ctx.emit({ type: 'item.upsert', item: { id: `a_${turn}`, kind: 'assistant', ts: turn, text: `Answer ${turn}`, streaming: true } });
        ctx.emit({ type: 'item.upsert', item: { id: `a_${turn}`, kind: 'assistant', ts: turn, text: `Answer ${turn}` } });
        ctx.emit({ type: 'item.upsert', item: { id: `t_${turn}`, kind: 'turn', ts: turn, status: 'completed', durationMs: 1 } });
        ctx.emit({ type: 'status', status: 'idle' });
      },
      interrupt: async () => undefined,
      setModel: async () => undefined,
      setEffort: async () => undefined,
      setPermissionMode: async () => undefined,
      dispose: async () => { script.disposals++; }
    };
  }
}));

let dir = '';
const managers: SessionManager[] = [];
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-session-instructions-'));
  script.sent.length = 0;
  script.starts.length = 0;
  script.contexts.length = 0;
  script.failSend = false;
  script.turns = 0;
  script.disposals = 0;
});
afterEach(async () => {
  for (const manager of managers.splice(0)) {
    await manager.stopAll();
    await manager.flushPendingPersists();
  }
  await fs.rm(dir, { recursive: true, force: true });
});

async function fixture(appText: string | undefined | ((harness: HarnessId) => Promise<string | undefined>) = 'App instructions.') {
  const store = new SessionStore(dir);
  await store.load();
  const settings = defaultSettings();
  settings.providers = [];
  const manager = new SessionManager({
    store,
    settings: { get: () => settings, update: async (patch) => Object.assign(settings, patch) } as SessionManagerDeps['settings'],
    runtime: {} as SessionManagerDeps['runtime'],
    analytics: { touchSession: vi.fn(), recordToolCall: vi.fn(), recordUsage: vi.fn(), recordTurn: vi.fn(), recordUserMessage: vi.fn(), recordUserInputs: vi.fn(), flush: vi.fn() } as unknown as SessionManagerDeps['analytics'],
    getSecret: async () => undefined,
    pushEvent: vi.fn(),
    pushSessions: vi.fn(),
    notify: vi.fn(),
    log: vi.fn(),
    appInstructions: typeof appText === 'function' ? appText : async () => appText,
    knowledgeDigest: async () => 'Project knowledge.'
  });
  managers.push(manager);
  return { manager, store, settings };
}

const config = (harness: HarnessId, appendSystemPrompt = '  Session instructions.  ') => ({ harness, projectRoot: dir, permissionMode: 'plan' as const, appendSystemPrompt });

// These all share the existing first-message priming contract, not a replacement system prompt.
describe('session instruction preamble', () => {
  it('checks live session ownership and tool switches on every post and coalesces repeat requests', async () => {
    const { manager, settings } = await fixture();
    const { id } = await manager.create({ config: { ...config('pi'), permissionMode: 'auto' }, title: 'Review' });
    await manager.send(id, { text: 'Report' });
    const input = { url: 'https://github.com/o/r/pull/7', head: 'a'.repeat(40), base: 'main', summary: 'Fix exports.', reason: 'Permissions.' };
    const post = () => manager['postMergeRequest'](id, input, 'tool');
    const meta = manager.get(id);
    const active = manager['active'].get(id);
    if (!meta || !active) throw new Error('Missing runtime');
    const get = vi.spyOn(manager, 'get');
    get.mockReturnValueOnce({ ...meta, archived: true });
    expect(post()).toBe(false);
    get.mockReturnValueOnce({ ...meta, config: { ...meta.config, permissionMode: 'plan' } });
    expect(post()).toBe(false);
    get.mockReturnValueOnce({ ...meta, bot: { botId: 'dev', role: 'job', jobId: 'job_1' } });
    expect(post()).toBe(false);
    get.mockRestore();
    const controlled = vi.spyOn(manager['controlled'], 'has').mockReturnValueOnce(true);
    expect(post()).toBe(false);
    controlled.mockRestore();
    active.sharedSkillTurn = true;
    expect(post()).toBe(false);
    active.sharedSkillTurn = undefined;
    settings.mcpDisabledBuiltins = ['vocs-merge'];
    expect(post()).toBe(false);
    settings.mcpDisabledBuiltins = [];
    settings.mcpProjectState = { [meta.config.projectRoot]: { disabledBuiltin: ['vocs-merge'] } };
    expect(post()).toBe(false);
    settings.mcpProjectState = {};
    const cards = async () => (await manager.transcript(id)).filter(item => item.kind === 'info' && item.mergeRequest);
    expect(await cards()).toEqual([]);
    expect(post()).toBe(true);
    expect(post()).toBe(true);
    expect(await cards()).toHaveLength(1);
  });

  it('coalesces a pending merge request after restart but accepts a new one after resolution', async () => {
    const { manager } = await fixture();
    const { id } = await manager.create({ config: { ...config('pi'), permissionMode: 'auto' }, title: 'Review' });
    const input = { url: 'https://github.com/o/r/pull/7', head: 'a'.repeat(40), base: 'main', summary: 'Fix exports.', reason: 'Permissions.' };
    await manager.send(id, { text: 'Report' });
    expect(await manager['postMergeRequest'](id, input, 'tool')).toBe(true);
    await manager.stopAll();
    await manager.flushPendingPersists();

    const { manager: resumed, store } = await fixture();
    const original = (await store.readTranscript(id)).find(item => item.kind === 'info' && item.mergeRequest);
    if (original?.kind !== 'info') throw new Error('Missing persisted card');
    expect(original.mergeRequest).toMatchObject({ ...input, sessionId: id });
    const read = vi.spyOn(store, 'readTranscript');
    await resumed.send(id, { text: 'Resume' });
    expect(read).not.toHaveBeenCalled();
    const post = () => resumed['postMergeRequest'](id, { ...input, summary: 'Updated summary.' }, 'handoff');
    const cards = async () => (await resumed.transcript(id)).filter(item => item.kind === 'info' && item.mergeRequest);
    expect(await post()).toBe(true);
    expect(await cards()).toEqual([original]);
    resumed.resolveMergeCard(id, original, 'dismissed');
    expect(await Promise.all([post(), post()])).toEqual([true, true]);
    expect(await cards()).toMatchObject([
      { id: original.id, mergeRequest: { outcome: 'dismissed' } },
      { mergeRequest: { ...input, summary: 'Updated summary.', source: 'handoff' } }
    ]);
  });

  it('shares a cold merge lookup and rechecks runtime ownership and switches before posting', async () => {
    const { manager, store, settings } = await fixture();
    const { id } = await manager.create({ config: { ...config('pi'), permissionMode: 'auto' }, title: 'Review' });
    await manager.send(id, { text: 'Report' });
    const input = { url: 'https://github.com/o/r/pull/7', head: 'a'.repeat(40), base: 'main', summary: 'Fix exports.', reason: 'Permissions.' };
    const post = () => manager['postMergeRequest'](id, input, 'tool');
    expect(await post()).toBe(true);
    await manager.clearTranscript(id);
    const gate = Promise.withResolvers<[]>();
    const read = vi.spyOn(store, 'readTranscript').mockReturnValueOnce(gate.promise);
    const stale = post();
    await manager.stop(id);
    await manager.send(id, { text: 'Resume' });
    gate.resolve([]);
    expect(await stale).toBe(false);
    const first = post();
    const second = post();
    settings.mcpDisabledBuiltins = ['vocs-merge'];
    expect(await Promise.all([first, second])).toEqual([false, false]);
    expect(read).toHaveBeenCalledTimes(2);
    expect((await manager.transcript(id)).some(item => item.kind === 'info' && item.mergeRequest)).toBe(false);
    settings.mcpDisabledBuiltins = [];
    expect(await post()).toBe(true);
    expect((await manager.transcript(id)).filter(item => item.kind === 'info' && item.mergeRequest)).toHaveLength(1);
  });

  it('does not post after the tool disconnects and logs a fallback lost to teardown', async () => {
    const { manager, store } = await fixture();
    const { id } = await manager.create({ config: { ...config('cursor'), permissionMode: 'auto' }, title: 'Review' });
    await manager.send(id, { text: 'Report' });
    await manager.clearTranscript(id);
    const input = { url: 'https://github.com/o/r/pull/7', head: 'a'.repeat(40), base: 'main', summary: 'Fix exports.', reason: 'Permissions.' };
    let connected = true;
    const tool = manager['postMergeRequest'](id, input, 'tool', () => connected);
    connected = false;
    expect(await tool).toBe(false);
    expect((await manager.transcript(id)).some(item => item.kind === 'info' && item.mergeRequest)).toBe(false);

    await manager.clearTranscript(id);
    const ctx = script.contexts.at(-1);
    if (!ctx) throw new Error('No harness');
    const gate = Promise.withResolvers<[]>();
    vi.spyOn(store, 'readTranscript').mockReturnValueOnce(gate.promise);
    const text = `Merge handoff: ${input.url} @ ${input.head} -> main\nSummary: Fix exports.\nWhy you: Permissions.`;
    ctx.emit({ type: 'item.upsert', item: { id: 'reply', kind: 'assistant', ts: 3, text } });
    ctx.emit({ type: 'item.upsert', item: { id: 'final', kind: 'turn', ts: 4, status: 'completed' } });
    await manager.stop(id);
    gate.resolve([]);
    await vi.waitFor(() => expect(manager['deps'].log).toHaveBeenCalledWith('warn', `[${id}] merge handoff reply did not produce a card`));
    expect((await manager.transcript(id)).some(item => item.kind === 'info' && item.mergeRequest)).toBe(false);
  });

  it.each(['cursor', 'codex-exec', 'pi'] as const)('delivers only a completed fallback merge handoff in %s', async harness => {
    const { manager, store } = await fixture();
    const meta = await manager.create({ config: { ...config(harness), permissionMode: 'auto' }, title: 'Review' });
    await manager.send(meta.id, { text: 'Report' });
    const ctx = script.contexts.at(-1);
    if (!ctx) throw new Error('No harness');
    const text = `Merge handoff: https://github.com/o/r/pull/7 @ ${'a'.repeat(40)} -> main\nSummary: Fix exports.\nWhy you: Permissions.`;
    const cards = async () => (await manager.transcript(meta.id)).filter(item => item.kind === 'info' && item.mergeRequest);
    ctx.emit({ type: 'item.upsert', item: { id: 'reply', kind: 'assistant', ts: 3, text, streaming: true } });
    ctx.emit({ type: 'item.upsert', item: { id: 'partial', kind: 'turn', ts: 3, status: 'completed' } });
    expect(await cards()).toEqual([]);
    ctx.emit({ type: 'item.upsert', item: { id: 'reply', kind: 'assistant', ts: 3, text } });
    ctx.emit({ type: 'item.upsert', item: { id: 'final', kind: 'turn', ts: 4, status: 'completed' } });
    if (harness === 'pi') return expect(await cards()).toEqual([]);
    expect(await cards()).toMatchObject([{ mergeRequest: { sessionId: meta.id, reason: 'Permissions.', source: 'handoff' } }]);
    await manager.stopAll();
    expect((await store.readTranscript(meta.id)).filter(item => item.kind === 'info' && item.mergeRequest)).toHaveLength(1);
  });

  it.each(['codex', 'codex-exec', 'cursor', 'acp', 'freehand'] as const)('primes %s once, in app/session/knowledge order, without changing the transcript', async (harness) => {
    const { manager, store } = await fixture();
    const meta = await manager.create({ config: config(harness), title: 'Instruction fixture' });
    const images = [{ mimeType: 'image/png', data: 'fixture' }];
    await manager.send(meta.id, { text: 'First question', images });
    await manager.send(meta.id, { text: 'Second question' });
    expect(script.sent.map((input) => input.text)).toEqual([
      'App instructions.\n\nSession instructions.\n\nProject knowledge.\n\nFirst question',
      'Second question'
    ]);
    expect(script.sent[0].images).toEqual(images);
    expect(manager.get(meta.id)?.pendingAppInstructions).toBeUndefined();
    expect(manager.get(meta.id)?.pendingKnowledgeDigest).toBeUndefined();
    expect(manager.get(meta.id)?.status).toBe('idle');
    const items = await manager.transcript(meta.id);
    expect(items.filter((item) => item.kind === 'user').map((item) => item.text)).toEqual(['First question', 'Second question']);
    expect(items.filter((item) => item.kind === 'turn').map((item) => item.status)).toEqual(['completed', 'completed']);
    expect((await store.readTranscript(meta.id)).filter((item) => item.kind === 'user').map((item) => item.text)).toEqual(['First question', 'Second question']);
  });

  it('sends session instructions even when no app instruction file exists, and keeps blank additions empty', async () => {
    const { manager } = await fixture('');
    const meta = await manager.create({ config: config('codex'), title: 'Session only' });
    await manager.send(meta.id, { text: 'Question' });
    expect(script.sent[0].text).toBe('Session instructions.\n\nProject knowledge.\n\nQuestion');
    const blank = await manager.create({ config: config('codex', ' \n '), title: 'Blank instructions' });
    await manager.send(blank.id, { text: 'Another question' });
    expect(script.sent[1].text).toBe('Project knowledge.\n\nAnother question');
  });

  it('retains priming across a rejected send and restart, then never repeats it on a resumed thread', async () => {
    const first = await fixture();
    const meta = await first.manager.create({ config: config('codex'), title: 'Retry fixture' });
    script.failSend = true;
    await expect(first.manager.send(meta.id, { text: 'Failed question' })).rejects.toThrow('injected send failure');
    expect(first.manager.get(meta.id)?.pendingAppInstructions).toBe(true);
    await first.manager.stopAll();
    await first.manager.flushPendingPersists();
    expect(script.disposals).toBe(1);

    const retry = await fixture();
    expect(retry.manager.get(meta.id)?.pendingAppInstructions).toBe(true);
    await retry.manager.send(meta.id, { text: 'Retry question' });
    expect(script.sent.slice(0, 2).map((input) => input.text)).toEqual([
      'App instructions.\n\nSession instructions.\n\nProject knowledge.\n\nFailed question',
      'App instructions.\n\nSession instructions.\n\nProject knowledge.\n\nRetry question'
    ]);
    await retry.manager.stopAll();
    await retry.manager.flushPendingPersists();
    const resumed = await fixture();
    expect(resumed.manager.get(meta.id)?.pendingAppInstructions).toBeUndefined();
    await resumed.manager.send(meta.id, { text: 'After restart' });
    expect(script.starts).toEqual([{}, {}, { codexThreadId: 'fixture-thread' }]);
    expect(script.sent.map((input) => input.text)).toHaveLength(3);
    expect(script.sent[2].text).toBe('After restart');
    expect(resumed.manager.get(meta.id)?.status).toBe('idle');
    const items = await resumed.manager.transcript(meta.id);
    expect(items.filter((item) => item.kind === 'user').map((item) => item.text)).toEqual(['Failed question', 'Retry question', 'After restart']);
    expect(items.filter((item) => item.kind === 'turn').map((item) => item.status)).toEqual(['completed', 'completed']);
  });

  it('places instructions before knowledge and fork context without duplicating either on later turns', async () => {
    const { manager, store } = await fixture();
    const source = await manager.create({ config: config('claude'), title: 'Fork source' });
    await store.appendTranscript(source.id, { id: 'prior', kind: 'user', ts: 1, text: 'Previous question' });
    const fork = (await manager.fork(source.id, 'codex'))!;
    await manager.send(fork.id, { text: 'Continue' });
    expect(script.sent[0].text).toMatch(/^App instructions\.\n\nSession instructions\.\n\nProject knowledge\.\n\n/);
    expect(script.sent[0].text).toContain('Previous question');
    expect(script.sent[0].text.endsWith('\n\nContinue')).toBe(true);
    await manager.send(fork.id, { text: 'Next' });
    expect(script.sent[1].text).toBe('Next');
    expect(manager.get(fork.id)?.pendingForkContext).toBeUndefined();
  });

  it.each(['pi', 'claude'] as const)('leaves %s instructions to its supported append-system-prompt path', async (harness) => {
    const { manager } = await fixture();
    const meta = await manager.create({ config: config(harness), title: 'Supported fixture' });
    await manager.send(meta.id, { text: 'Question' });
    expect(script.sent.map((input) => input.text)).toEqual(['Question']);
    const ctx = script.contexts[0];
    expect(sessionAppendPrompt(ctx.session(), await ctx.appInstructions?.())).toBe('App instructions.\n\nSession instructions.\n\nProject knowledge.');
  });

  it('delivers built-in transcript link guidance through AppInstructions.sessionPrompt across preamble and system-prompt harnesses', async () => {
    const instructions = new AppInstructions(dir);
    const { manager } = await fixture((harness) => instructions.sessionPrompt(harness));
    const codex = await manager.create({ config: config('codex', ''), title: 'Codex links' });
    await manager.send(codex.id, { text: 'Explain README' });
    expect(script.sent[0].text).toBe(`${BUILTIN_APP_PROMPT}\n\nProject knowledge.\n\nExplain README`);

    const claude = await manager.create({ config: config('claude', ''), title: 'Claude links' });
    await manager.send(claude.id, { text: 'Explain README' });
    expect(script.sent[1].text).toBe('Explain README');
    const claudeCtx = script.contexts[1];
    expect(sessionAppendPrompt(claudeCtx.session(), await claudeCtx.appInstructions?.())).toBe(`${BUILTIN_APP_PROMPT}\n\nProject knowledge.`);
  });
});
