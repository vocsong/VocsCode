/**
 * The execution log store: append and reload, dedupe, reclassification on a classifier bump,
 * retention, transcript backfill with turns, model attribution and write-failure recovery.
 */
import os from 'node:os';
import path from 'node:path';
import fsSync, { promises as fs } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiagnosticEventInput } from '../src/main/diagnostics';
import { ExecutionLog, type ExecutionContext, type TurnItem } from '../src/main/analytics-executions';
import { SqliteWorkerHost } from '../src/main/sqlite/host';
import type { ExecutionRecord } from '../src/shared/analytics/records';
import { OUTCOME_CLASSIFIER_VERSION } from '../src/shared/analytics/taxonomy';
import type { FileChange, SessionMeta, TranscriptItem, UsageTotals } from '../src/shared/types';
import { openLog, openStore, removeStoreDirs } from './support/analytics-stores';

const dirs: string[] = [];
afterAll(() => removeStoreDirs(dirs));
function tmpDir(): string {
  const d = fsSync.mkdtempSync(path.join(os.tmpdir(), 'vocs-exec-log-'));
  dirs.push(d);
  return d;
}

const log = () => undefined;
const T0 = Date.parse('2026-09-10T10:00:00Z');
const ZERO: UsageTotals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 };

// ExecutionLog.load prunes against the wall clock, not the ingest timestamp.
beforeEach(() => {
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

function ctx(over: Partial<ExecutionContext> = {}): ExecutionContext {
  return { harness: 'pi', projectRoot: '/repo', activeModel: { provider: 'p', model: 'm' }, ingest: 'live', now: T0 + 100, ...over };
}

function tool(id: string, command: string, output: string | undefined, status: 'done' | 'error' | 'declined' | 'running' = output === undefined ? 'done' : 'error', extra: Partial<Extract<TranscriptItem, { kind: 'tool' }>> = {}): Extract<TranscriptItem, { kind: 'tool' }> {
  return { id, kind: 'tool', ts: T0, name: 'bash', hint: 'execute', input: { command }, output, status, ...extra };
}

function meta(id: string, harness: SessionMeta['config']['harness'], model?: { provider: string; model: string }): SessionMeta {
  return { id, title: id, createdAt: T0, updatedAt: T0, config: { harness, permissionMode: 'ask', projectRoot: '/repo' }, cwd: '/repo', status: 'idle', harnessRef: {}, usage: { ...ZERO }, activeModel: model };
}

describe('ExecutionLog', () => {
  it('records each finished call once, persists it and reloads it with the same classification', async () => {
    const dir = tmpDir();
    const a = openLog(dir, { log, platform: 'win32', release: '10.0', arch: 'x64' });
    await a.load();
    expect(a.recordTool('s1', tool('t1', 'rg foo src', undefined, 'running'), ctx())).toBeNull();
    const r = a.recordTool('s1', tool('t1', 'rg foo src', 'Command exited with code 1'), ctx())!;
    expect(r).toMatchObject({ id: 's1:t1', harness: 'pi', model: 'p/m', role: 'parent', os: 'win32-10.0', arch: 'x64', turn: 0, ingest: 'live', endTs: T0 + 100 });
    expect(r.derived).toMatchObject({ outcome: 'informational', category: 'search_no_match' });
    expect(a.recordTool('s1', tool('t1', 'rg foo src', 'Command exited with code 1'), ctx())).toBeNull();
    expect(a.version).toBe(1);
    await a.flush();

    const b = openLog(dir, { log, platform: 'win32', release: '10.0' });
    await b.load();
    expect(b.all()).toHaveLength(1);
    expect(b.all()[0]).toEqual(r);
    // The reloaded log still refuses the same id.
    expect(b.recordTool('s1', tool('t1', 'rg foo src', 'Command exited with code 1'), ctx())).toBeNull();
  });

  it('measures added lines from the call diff, never crediting a rename and never guessing a missing one', async () => {
    const dir = tmpDir();
    const a = openLog(dir, { log, platform: 'win32', release: '10.0' });
    await a.load();
    const change = (file: string, diff: string | undefined, kind: FileChange['kind'] = 'update'): FileChange => ({ path: file, kind, ...(diff === undefined ? {} : { diff }) });
    const record = (id: string, changes: FileChange[]) => a.recordTool('s1', { ...tool(id, 'edit', undefined), name: 'Edit', changes }, ctx())!;

    // A modification is a removed line plus its replacement, so the diff counts both as added output.
    expect(record('t1', [change('a.ts', '--- a.ts\n+++ a.ts\n@@ -1,2 +1,3 @@\n-gone\n+new\n+extra\n')]).addedLines).toBe(2);
    // The +++ header is a header, not code.
    expect(record('t2', [change('b.ts', '--- b.ts\n+++ b.ts\n@@ -0,0 +1,1 @@\n+one\n')]).addedLines).toBe(1);
    // Removing code adds nothing, however many lines it removes.
    expect(record('t3', [change('c.ts', '--- c.ts\n+++ /dev/null\n@@ -1,3 +0,0 @@\n-a\n-b\n-c\n', 'delete')]).addedLines).toBe(0);
    // A move is a delete plus an add of identical content; crediting it would count the code twice.
    expect(record('t4', [change('d.ts', '--- d.ts\n+++ e.ts\n@@ -1,2 +1,2 @@\n-x\n-y\n+x\n+y\n', 'rename')]).addedLines).toBe(0);
    // A change the harness could not diff is unmeasured, not zero.
    expect(record('t5', [change('e.ts', undefined)]).addedLines).toBeUndefined();
    // One undiffable change leaves the whole call unmeasured rather than silently undercounting it.
    expect(record('t6', [change('f.ts', '--- f.ts\n+++ f.ts\n@@ -0,0 +1,1 @@\n+one\n'), change('g.ts', undefined)]).addedLines).toBeUndefined();
    // A call that touched no file wrote nothing.
    expect(a.recordTool('s1', tool('t7', 'ls', undefined), ctx())!.addedLines).toBe(0);

    await a.flush();
    const b = openLog(dir, { log, platform: 'win32', release: '10.0' });
    await b.load();
    expect(b.all().find((r) => r.id === 's1:t1')?.addedLines).toBe(2);
    expect(b.all().find((r) => r.id === 's1:t5')?.addedLines).toBeUndefined();
  });

  it('stores the turn token facts the harness reported and leaves an unreported turn unmeasured', async () => {
    const dir = tmpDir();
    const a = openLog(dir, { log, platform: 'win32', release: '10.0' });
    await a.load();
    const turn = (n: number, item: Partial<TurnItem>) => {
      a.recordUser('s1', { id: `u${n}`, kind: 'user', ts: T0 + n * 1000, text: 'go' }, ctx({ now: T0 + n * 1000 }));
      return a.recordTurn('s1', { id: `turn${n}`, kind: 'turn', ts: T0 + n * 1000 + 500, status: 'completed', ...item }, ctx({ now: T0 + n * 1000 + 500 }));
    };

    expect(turn(1, { usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 }, costUsd: 0.5 }).usage).toEqual({ inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40, costUsd: 0.5 });
    // A harness that reports no counters (ACP) leaves the turn unmeasured rather than free.
    expect(turn(2, {}).usage).toBeUndefined();
    // Reported zeros are not a measurement either: there would be no tokens to divide by.
    expect(turn(3, { usage: ZERO }).usage).toBeUndefined();
    // Cost without any tokens still counts as something the turn cost.
    expect(turn(4, { costUsd: 0.25 }).usage).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.25 });

    await a.flush();
    const b = openLog(dir, { log, platform: 'win32', release: '10.0' });
    await b.load();
    expect(b.allTurns().find((t) => t.turn === 1)?.usage?.outputTokens).toBe(20);
    expect(b.allTurns().find((t) => t.turn === 2)?.usage).toBeUndefined();
  });

  it('does not reopen an unfinished turn from before a harness switch after restart', async () => {
    const dir = tmpDir();
    const now = Date.now();
    const oldModel = { provider: 'anthropic', model: 'sonnet' };
    const newModel = { provider: 'openai', model: 'gpt-5' };
    const session = meta('s_switch', 'claude', oldModel);
    const before = openStore(dir, { log });
    await before.load([session]);
    before.recordUserMessage(session, { id: 'old-user', kind: 'user', ts: now, text: 'start' }, now);
    session.config.harness = 'native';
    session.activeModel = newModel;
    before.touchSession(session);
    await before.flush();

    const after = openStore(dir, { log });
    await after.load([session]);
    after.recordToolCall(session.id, tool('new-tool', 'ls', undefined, 'done', { ts: now + 1000 }), now + 1000);
    after.recordTurn(session, { id: 'new-turn', kind: 'turn', ts: now + 2000, status: 'completed' }, now + 2000);

    expect(after.executions.allTurns().map(({ harness, model, status }) => [harness, model, status])).toEqual([
      ['claude', 'anthropic/sonnet', 'open'],
      ['native', 'openai/gpt-5', 'completed']
    ]);
    expect(after.executions.all()[0]).toMatchObject({ harness: 'native', model: 'openai/gpt-5', turn: 0 });
    await after.flush();
  });

  it('re-derives outcomes from stored facts when the classifier version moves, and rewrites the file (JSONL fallback)', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'analytics-executions.jsonl');
    const a = openLog(dir, { log, platform: 'win32', release: '10.0', disableSqlite: true });
    await a.load();
    a.recordTool('s1', tool('t1', 'rg foo src', 'Command exited with code 1'), ctx());
    await a.flush();
    // Simulate a record written by an older classifier that called this an unexpected failure.
    const lines = (await fs.readFile(file, 'utf8')).trim().split('\n');
    const stale = JSON.parse(lines[0]) as { derived: ExecutionRecord['derived'] };
    stale.derived = { outcome: 'failure', category: 'unknown_failure', source: 'unknown', signature: 'old', method: 'unknown', confidence: 'low', classifier: 0 };
    await fs.writeFile(file, `${JSON.stringify(stale)}\n${lines[0]}\n`, 'utf8');
    await fs.writeFile(path.join(dir, 'analytics-executions.meta.json'), JSON.stringify({ version: 2, classifierVersion: 0, backfilled: {} }), 'utf8');

    const b = openLog(dir, { log, platform: 'win32', release: '10.0', disableSqlite: true });
    await b.load();
    expect(b.all()).toHaveLength(1);
    expect(b.all()[0].derived).toMatchObject({ outcome: 'informational', category: 'search_no_match', classifier: OUTCOME_CLASSIFIER_VERSION });
    await b.flush();
    const rewritten = (await fs.readFile(file, 'utf8')).trim().split('\n');
    expect(rewritten).toHaveLength(1);
    expect(JSON.parse(await fs.readFile(path.join(dir, 'analytics-executions.meta.json'), 'utf8')).classifierVersion).toBe(OUTCOME_CLASSIFIER_VERSION);
  });

  it('applies retention by age and by count on load', async () => {
    const dir = tmpDir();
    const a = openLog(dir, { log, platform: 'linux', release: '6', retention: { maxRecords: 3, maxDays: 30 } });
    await a.load();
    const now = T0 + 40 * 86_400_000;
    a.recordTool('s1', { ...tool('old', 'ls', undefined), ts: T0 }, ctx({ now: T0 }));
    for (let i = 0; i < 5; i++) a.recordTool('s1', { ...tool(`n${i}`, 'ls', undefined), ts: now - i * 1000 }, ctx({ now }));
    await a.flush();
    const b = openLog(dir, { log, platform: 'linux', release: '6', retention: { maxRecords: 3, maxDays: 30 } });
    vi.setSystemTime(now);
    await b.load();
    expect(b.all().map((r) => r.id)).toEqual(['s1:n2', 's1:n1', 's1:n0']);
    expect(b.retainedFirstTs()).toBe(now - 2000);
  });

  it('replays a transcript in order so calls land in their turns and legacy items are marked', async () => {
    const dir = tmpDir();
    const a = openLog(dir, { log, platform: 'win32', release: '10.0' });
    await a.load();
    const items: TranscriptItem[] = [
      { id: 'u1', kind: 'user', ts: T0, text: 'do it' },
      { ...tool('a', 'rg x src', 'Command exited with code 1'), ts: T0 + 1000 },
      { ...tool('b', 'legacy', undefined, 'error'), ts: T0 + 2000 },
      { id: 'turn1', kind: 'turn', ts: T0 + 3000, status: 'completed', durationMs: 3000 },
      { id: 'u2', kind: 'user', ts: T0 + 4000, text: 'again' },
      { ...tool('c', 'ls', undefined), ts: T0 + 5000 },
      { id: 'turn2', kind: 'turn', ts: T0 + 6000, status: 'failed' }
    ];
    // Out of order on disk: the replay sorts by timestamp.
    const count = a.backfillTranscript('s1', [items[5], items[0], items[3], items[1], items[6], items[2], items[4]], { harness: 'pi', projectRoot: '/repo', activeModel: { provider: 'p', model: 'm' } });
    expect(count).toBe(3);
    const byId = new Map(a.all().map((r) => [r.id, r]));
    expect(byId.get('s1:a')).toMatchObject({ turn: 1, ingest: 'backfill', endTs: T0 + 1000, derived: { category: 'search_no_match' } });
    expect(byId.get('s1:b')).toMatchObject({ turn: 1, derived: { category: 'legacy_unclassified', outcome: 'unknown' } });
    expect(byId.get('s1:c')).toMatchObject({ turn: 2 });
    expect(a.allTurns().map((t) => [t.id, t.status, t.startTs, t.endTs])).toEqual([
      ['s1:turn:1', 'completed', T0, T0 + 3000],
      ['s1:turn:2', 'failed', T0 + 4000, T0 + 6000]
    ]);
    await a.markBackfilled('s1', count);
    expect(a.isBackfilled('s1')).toBe(true);
    const b = openLog(dir, { log, platform: 'win32', release: '10.0' });
    await b.load();
    expect(b.isBackfilled('s1')).toBe(true);
    expect(b.allTurns()).toHaveLength(2);
    // A live call after reload continues in the next turn once a new user message arrives.
    b.recordUser('s1', { id: 'u3', kind: 'user', ts: T0 + 7000, text: 'more' }, ctx({ now: T0 + 7000 }));
    expect(b.recordTool('s1', { ...tool('d', 'ls', undefined), ts: T0 + 8000 }, ctx({ now: T0 + 8000 }))!.turn).toBe(3);
    // A queued steer does not open a turn while one is running.
    expect(b.recordUser('s1', { id: 'u4', kind: 'user', ts: T0 + 9000, text: 'steer', queuedAs: 'steer' }, ctx())).toBeNull();
  });

  it('22 · charges a Claude subagent call to the generating model and keeps the parent model', async () => {
    const a = openLog(tmpDir(), { log, platform: 'win32', release: '10.0' });
    await a.load();
    const c = ctx({ harness: 'claude', activeModel: { provider: 'anthropic', model: 'claude-opus-5' }, model: { provider: 'anthropic', model: 'claude-opus-5' } });
    const parent = a.recordTool('s1', { ...tool('p', 'ls', undefined), name: 'Bash', model: 'claude-opus-5' }, c)!;
    const sub = a.recordTool('s1', { ...tool('s', 'ls', undefined), name: 'Bash', model: 'claude-haiku-4-5', parentId: 'p' }, c)!;
    expect(parent).toMatchObject({ model: 'anthropic/claude-opus-5', role: 'parent' });
    expect(parent.parentModel).toBeUndefined();
    expect(sub).toMatchObject({ model: 'anthropic/claude-haiku-4-5', parentModel: 'anthropic/claude-opus-5', role: 'subagent' });
    // pi's delegated runs become weighted summaries, never N errors.
    const run = a.recordSubagent('s1', { agentId: 'ag1', status: 'error', toolUses: 12, model: { provider: 'p', model: 'sub' }, error: 'boom' }, ctx())!;
    expect(run).toMatchObject({ weight: 12, role: 'subagent', model: 'p/sub', parentModel: 'p/m', derived: { category: 'subagent_failed' } });
    expect(a.recordSubagent('s1', { agentId: 'ag1', status: 'error', toolUses: 12 }, ctx())).toBeNull();
    expect(a.recordSubagent('s1', { agentId: 'ag2', status: 'aborted', toolUses: 2 }, ctx())!.derived).toMatchObject({ outcome: 'control', category: 'cancelled' });
    // Explicit unknown identity is not the legacy absence that inherited the active model.
    expect(a.recordSubagent('s1', { agentId: 'ag3', status: 'completed', model: null, toolUses: 3 }, ctx())).toMatchObject({ model: '/(unknown)', parentModel: 'p/m', weight: 3 });
    expect(a.recordSubagent('s1', { agentId: 'ag4', status: 'completed', toolUses: 1 }, ctx())).toMatchObject({ model: 'p/m' });
  });

  it('keeps unwritten lines after a failed append and writes them on the next flush (JSONL fallback)', async () => {
    const dir = tmpDir();
    const file = path.join(dir, 'analytics-executions.jsonl');
    const warnings: string[] = [];
    const a = openLog(dir, { log: (level, m) => level === 'warn' && warnings.push(m), platform: 'linux', release: '6', disableSqlite: true });
    await a.load();
    // A directory in the file's place makes the append fail.
    await fs.mkdir(file);
    a.recordTool('s1', tool('t1', 'ls', undefined), ctx());
    await a.flush();
    expect(warnings.some((w) => w.includes('append failed'))).toBe(true);
    await fs.rmdir(file);
    a.recordTool('s1', tool('t2', 'ls', undefined), ctx());
    await a.flush();
    const lines = (await fs.readFile(file, 'utf8')).trim().split('\n');
    expect(lines.map((l) => JSON.parse(l).id)).toEqual(['s1:t1', 's1:t2']);
  });

  it('queries by id, signature and session, most recent first, bounded', async () => {
    const a = openLog(tmpDir(), { log, platform: 'win32', release: '10.0' });
    await a.load();
    a.recordTool('s1', { ...tool('a', 'foo', '/usr/bin/bash: line 1: foo: command not found\n\nCommand exited with code 127'), ts: T0 }, ctx());
    a.recordTool('s2', { ...tool('b', 'foo', '/usr/bin/bash: line 1: foo: command not found\n\nCommand exited with code 127'), ts: T0 + 1000 }, ctx());
    a.recordTool('s2', { ...tool('c', 'ls', undefined), ts: T0 + 2000 }, ctx());
    expect(a.query({ signature: 'bash | command_not_found | foo' }).map((r) => r.id)).toEqual(['s2:b', 's1:a']);
    expect(a.query({ signature: 'bash | command_not_found | foo', limit: 1 }).map((r) => r.id)).toEqual(['s2:b']);
    expect(a.query({ sessionId: 's2' }).map((r) => r.id)).toEqual(['s2:c', 's2:b']);
    expect(a.query({ ids: ['s1:a', 'nope'] }).map((r) => r.id)).toEqual(['s1:a']);
    expect(a.query({ sessionId: 's2', days: 1 }, T0 + 3 * 86_400_000)).toEqual([]);
  });

  it('retries a failed replay append without duplicating a turn recorded without a user message (JSONL fallback)', async () => {
    const dir = tmpDir();
    const now = Date.now();
    const terminal: TurnItem = { id: 'prior-turn', kind: 'turn', ts: now, status: 'completed', durationMs: 100 };
    const before = openLog(dir, { log, disableSqlite: true });
    await before.load();
    before.recordTurn('s1', terminal, ctx({ now: now + 50 }));
    await before.flush();

    const after = openLog(dir, { log, disableSqlite: true });
    await after.load();
    const replay = { harness: 'native', projectRoot: '/repo' };
    const rows = [tool('recovered', 'ls', undefined, 'done', { ts: now - 25 }), terminal];
    const append = fs.appendFile;
    const failingAppend = vi.spyOn(fs, 'appendFile').mockImplementationOnce(async (file, data, options) => {
      await append(file, String(data).slice(0, 42), options);
      throw new Error('disk full after partial append');
    });
    try {
      await after.markBackfilled('s1', after.backfillTranscript('s1', rows, replay));
    } finally {
      failingAppend.mockRestore();
    }
    expect(after.isBackfilled('s1')).toBe(false);

    expect(after.backfillTranscript('s1', rows, replay)).toBe(0);
    await after.markBackfilled('s1', 1);

    const reloaded = openLog(dir, { log, disableSqlite: true });
    await reloaded.load();
    expect(reloaded.isBackfilled('s1')).toBe(true);
    expect(reloaded.allTurns().map(({ turn, harness }) => [turn, harness])).toEqual([[1, 'pi']]);
    expect(reloaded.all()[0]).toMatchObject({ turn: 1, harness: 'pi', model: 'p/m' });
  });

  it.each([true, false])('completes a retained historical turn and honors the next ordinary send after a switch (receiving turn retained: %s)', async (retained) => {
    const dir = tmpDir();
    const now = Date.now();
    const claude = ctx({ harness: 'claude', activeModel: { provider: 'anthropic', model: 'sonnet' } });
    const native = ctx({ harness: 'native', activeModel: { provider: 'openai', model: 'gpt-5' } });
    const oldUser = { id: 'old-user', kind: 'user', ts: now, text: 'first' } as const;
    const abandoned = { id: 'abandoned', kind: 'user', ts: now + 200, text: 'second' } as const;
    const newUser = { id: 'new-user', kind: 'user', ts: now + 300, text: 'third', queuedAs: 'now' } as const;
    const newEnd: TurnItem = { id: 'new-end', kind: 'turn', ts: now + 500, status: 'completed' };
    const before = openLog(dir, { log });
    await before.load();
    before.recordUser('s1', oldUser, claude);
    before.recordUser('s1', abandoned, claude);
    before.closeOpenTurn('s1');
    if (retained) {
      before.recordUser('s1', newUser, native);
      before.recordTurn('s1', newEnd, { ...native, now: now + 501 });
    }
    await before.flush();

    const after = openLog(dir, { log });
    await after.load();
    after.backfillTranscript('s1', [
      oldUser, { id: 'old-end', kind: 'turn', ts: now + 100, status: 'completed' }, abandoned,
      newUser, tool('new-tool', 'ls', undefined, 'done', { ts: now + 400 }), newEnd
    ], native);
    expect(after.allTurns().map(({ turn, harness, status }) => [turn, harness, status])).toEqual([
      [1, 'claude', 'completed'], [2, 'claude', 'open'], [3, 'native', 'completed']
    ]);
    expect(after.all()[0]).toMatchObject({ turn: 3, harness: 'native', model: 'openai/gpt-5' });
    await after.flush();
  });

  it('does not invent a replay turn for an immediate send already covered by a retained terminal', async () => {
    const dir = tmpDir();
    const now = Date.now();
    const start = { id: 'start', kind: 'user', ts: now, text: 'start' } as const;
    const during = { id: 'during', kind: 'user', ts: now + 100, text: 'follow up', queuedAs: 'now' } as const;
    const terminal: TurnItem = { id: 'end', kind: 'turn', ts: now + 200, status: 'completed' };
    const before = openLog(dir, { log });
    await before.load();
    before.recordUser('s1', start, ctx());
    expect(before.recordUser('s1', during, ctx())).toBeNull();
    before.recordTurn('s1', terminal, ctx({ now: now + 201 }));
    await before.flush();

    const after = openLog(dir, { log });
    await after.load();
    after.backfillTranscript('s1', [start, during, terminal], ctx());
    expect(after.allTurns().map(({ turn, status }) => [turn, status])).toEqual([[1, 'completed']]);
    await after.flush();
  });

  it('leaves a matched live turn open when startup replay encounters its transcript completion', async () => {
    const a = openLog(tmpDir(), { log });
    await a.load();
    const start = { id: 'live-start', kind: 'user', ts: T0, text: 'go' } as const;
    const terminal: TurnItem = { id: 'live-end', kind: 'turn', ts: T0 + 200, status: 'completed' };
    a.recordUser('s1', start, ctx());
    a.backfillTranscript('s1', [start, terminal], ctx());
    expect(a.allTurns().map(({ turn, status }) => [turn, status])).toEqual([[1, 'open']]);
    a.recordTurn('s1', terminal, ctx({ now: terminal.ts }));
    expect(a.allTurns().map(({ turn, status }) => [turn, status])).toEqual([[1, 'completed']]);
    await a.flush();
  });
});

describe('AnalyticsStore with the execution log', () => {
  it.each(['now', 'queue'] as const)('reuses retained turns and their attribution when startup replays a switched session (first send: %s)', async (mode) => {
    const dir = tmpDir();
    const now = Date.now();
    const session = meta('s_replay', 'native', { provider: 'openai', model: 'gpt-5' });
    const before = openStore(dir, { log });
    await before.load([session]);
    // A retained record written by an older app has timestamps but no transcript item IDs.
    await fs.writeFile(path.join(dir, 'analytics-executions.jsonl'), JSON.stringify({
      k: 't', v: 3, id: 's_replay:turn:1', sessionId: session.id, turn: 1,
      harness: 'claude', model: 'anthropic/sonnet', projectRoot: session.config.projectRoot,
      startTs: now, endTs: now + 501, status: 'completed', ingest: 'live'
    }) + '\n');
    const transcript: TranscriptItem[] = [
      { id: 'old-user', kind: 'user', ts: now, text: 'start', queuedAs: mode },
      tool('old-tool', 'ls', undefined, 'done', { ts: now + 100, model: 'haiku' }),
      { id: 'old-turn', kind: 'turn', ts: now + 500, status: 'completed' }
    ];
    if (mode === 'now') transcript.splice(1, 0, { id: 'old-steer', kind: 'user', ts: now, text: 'steer the same turn', queuedAs: 'steer' });
    const after = openStore(dir, { log });
    await after.load([session], async () => transcript);
    await after.whenBackfilled();

    expect(after.executions.allTurns().map(({ turn, harness, model, ingest }) => [turn, harness, model, ingest])).toEqual([
      [1, 'claude', 'anthropic/sonnet', 'live']
    ]);
    expect(after.executions.all()[0]).toMatchObject({ turn: 1, harness: 'claude', model: 'anthropic/haiku' });
    expect(after.summary(0, now + 1000).reliability.turns.closed).toBe(1);
  });

  it('keeps startup replay separate from a live turn admitted while the transcript is read', async () => {
    const dir = tmpDir();
    const now = Date.now();
    const session = meta('s_race', 'native', { provider: 'openai', model: 'gpt-5' });
    const before = openStore(dir, { log });
    await before.load([session]);
    const read = Promise.withResolvers<TranscriptItem[]>();
    const after = openStore(dir, { log });
    await after.load([session], () => read.promise);
    after.recordUserMessage(session, { id: 'live-user', kind: 'user', ts: now + 1000, text: 'new' });
    read.resolve([{ id: 'historical-user', kind: 'user', ts: now, text: 'old' }]);
    await after.whenBackfilled();
    after.recordToolCall(session.id, tool('live-tool', 'ls', undefined, 'done', { ts: now + 1200 }));
    after.recordTurn(session, { id: 'live-turn', kind: 'turn', ts: now + 1500, status: 'completed' });

    expect(after.executions.allTurns().map(({ turn, status, ingest }) => [turn, status, ingest])).toEqual([
      [1, 'completed', 'live'], [2, 'open', 'backfill']
    ]);
    expect(after.executions.all()[0]?.turn).toBe(1);
    await after.flush();
  });

  it('files live tool calls, user turns and subagent runs into the log and exposes the reliability report', async () => {
    const dir = tmpDir();
    const store = openStore(dir, { log, executionLog: { platform: 'win32', release: '10.0' } });
    const m = meta('s1', 'pi', { provider: 'p', model: 'm' });
    await store.load([m]);
    store.noteHarnessVersion('pi', '0.85.1');
    store.recordUserMessage(m, { id: 'u1', kind: 'user', ts: T0, text: 'go' }, T0);
    store.recordToolCall('s1', { ...tool('a', 'rg x src', 'Command exited with code 1'), ts: T0 + 1000 }, T0 + 1100, { provider: 'p', model: 'm' });
    store.recordToolCall('s1', { ...tool('b', 'foo', '/usr/bin/bash: line 1: foo: command not found\n\nCommand exited with code 127'), ts: T0 + 2000 }, T0 + 2100);
    store.recordToolCall('s1', { ...tool('c', 'foo --ok', undefined), ts: T0 + 3000 }, T0 + 3100);
    store.recordTurn(m, { id: 'turn1', kind: 'turn', ts: T0 + 4000, status: 'completed', durationMs: 4000 }, T0 + 4000);
    // An unknown session is never filed under a guessed harness.
    store.recordToolCall('ghost', tool('z', 'ls', undefined), T0 + 5000);
    await store.flush();

    const records = store.executions.all();
    expect(records.map((r) => [r.id, r.turn, r.harnessVersion, r.derived.outcome])).toEqual([
      ['s1:a', 1, '0.85.1', 'informational'],
      ['s1:b', 1, '0.85.1', 'failure'],
      ['s1:c', 1, '0.85.1', 'success']
    ]);
    const summary = store.summary(30, T0 + 5000);
    expect(summary.reliability.overall.counts).toMatchObject({ executed: 3, informational: 1, failure: 1, success: 1 });
    expect(summary.reliability.overall.incidents).toMatchObject({ incidents: 1, recovered: 1 });
    expect(summary.reliability.turns).toMatchObject({ closed: 1, completed: 1, completedWithFailure: 1 });
    expect(summary.reliability.byHarnessVersion.map((r) => r.key)).toEqual(['pi@0.85.1']);
    // The legacy per-tool counters still count the raw error statuses (and, as before, the unknown session's call).
    expect(summary.toolTotals).toMatchObject({ calls: 4, errors: 2 });
    expect(store.queryExecutions({ signature: 'bash | command_not_found | foo' }).map((r) => r.id)).toEqual(['s1:b']);

    // A restart with the same directory keeps everything and does not replay the transcript twice.
    const again = openStore(dir, { log, executionLog: { platform: 'win32', release: '10.0' } });
    await again.load([m], async () => [tool('a', 'rg x src', 'Command exited with code 1')]);
    await again.whenBackfilled();
    expect(again.executions.all()).toHaveLength(3);
    expect(again.summary(30, T0 + 5000).reliability.byHarnessVersion[0].counts.executed).toBe(3);
  });

  it('backfills transcripts of sessions that predate the log once, marking them as backfill', async () => {
    const dir = tmpDir();
    const transcript: TranscriptItem[] = [
      { id: 'u1', kind: 'user', ts: T0, text: 'go' },
      { ...tool('a', 'rg x src', 'Command exited with code 1'), ts: T0 + 1000 },
      { ...tool('b', 'ls', undefined), ts: T0 + 2000 },
      { id: 'turn1', kind: 'turn', ts: T0 + 3000, status: 'completed' }
    ];
    const reads: string[] = [];
    const store = openStore(dir, { log, executionLog: { platform: 'win32', release: '10.0' } });
    await store.load([meta('s1', 'claude', { provider: 'anthropic', model: 'opus' })], async (id) => {
      reads.push(id);
      return transcript;
    });
    await store.whenBackfilled();
    expect(store.executions.all().map((r) => [r.id, r.ingest, r.turn, r.model])).toEqual([
      ['s1:a', 'backfill', 1, 'anthropic/opus'],
      ['s1:b', 'backfill', 1, 'anthropic/opus']
    ]);
    expect(store.summary(0, T0 + 4000).reliability.coverage).toMatchObject({ backfilled: 2, executions: 2 });
    await store.flush();
    const second = openStore(dir, { log, executionLog: { platform: 'win32', release: '10.0' } });
    await second.load([meta('s1', 'claude', { provider: 'anthropic', model: 'opus' })], async (id) => {
      reads.push(id);
      return transcript;
    });
    await second.whenBackfilled();
    expect(second.executions.all()).toHaveLength(2);
    // The first load read the transcript (usage backfill + execution replay); the second only for the usage seed.
    expect(reads.filter((id) => id === 's1').length).toBeGreaterThanOrEqual(1);
    expect(second.executions.isBackfilled('s1')).toBe(true);
  });
});

describe('ExecutionLog worker-owned SQLite migration, quarantine, and fallback', () => {
  it('migrates legacy JSONL into WAL SQLite inside a transaction, reclassifies, and preserves .migrated backup', async () => {
    const dir = tmpDir();
    const legacy = openLog(dir, { log, platform: 'win32', release: '10.0', disableSqlite: true });
    await legacy.load();
    legacy.recordUser('s1', { id: 'u1', kind: 'user', ts: T0, text: 'run rg' }, ctx());
    legacy.recordTool('s1', tool('t1', 'rg foo src', 'Command exited with code 1'), ctx());
    legacy.recordTurn('s1', { id: 'turn1', kind: 'turn', ts: T0 + 500, status: 'completed' }, ctx({ now: T0 + 500 }));
    await legacy.markBackfilled('s1', 1);

    // Tamper the legacy JSONL row with classifier version 0 + duplicate line + corrupt line.
    const jsonlPath = path.join(dir, 'analytics-executions.jsonl');
    const rawLines = (await fs.readFile(jsonlPath, 'utf8')).trim().split('\n');
    const execLine = rawLines.map((l) => JSON.parse(l)).find((l) => l.k === 'x');
    execLine.derived = { outcome: 'failure', category: 'unknown_failure', source: 'unknown', signature: 'stale', method: 'unknown', confidence: 'low', classifier: 0 };
    await fs.writeFile(jsonlPath, `${rawLines.join('\n')}\n${JSON.stringify(execLine)}\n{broken json\n`, 'utf8');

    const events: DiagnosticEventInput[] = [];
    const migrated = openLog(dir, {
      log,
      platform: 'win32',
      release: '10.0',
      diagnostics: { emit: (e) => events.push(e) }
    });
    await migrated.load();
    expect(migrated.storageMode).toBe('sqlite');
    expect(migrated.isBackfilled('s1')).toBe(true);
    expect(migrated.all()).toHaveLength(1);
    expect(migrated.all()[0].derived).toMatchObject({
      outcome: 'informational',
      category: 'search_no_match',
      classifier: OUTCOME_CLASSIFIER_VERSION
    });
    expect(migrated.allTurns()).toHaveLength(1);

    // Original JSONL + meta renamed to `.migrated` backup; SQLite DB exists with WAL & indexes.
    await expect(fs.access(jsonlPath)).rejects.toThrow();
    await expect(fs.access(`${jsonlPath}.migrated`)).resolves.toBeUndefined();
    await expect(fs.access(path.join(dir, 'analytics-executions.meta.json.migrated'))).resolves.toBeUndefined();
    expect(events.some((e) => e.event === 'storage.analytics_migrate' && e.ok === true)).toBe(true);
    expect(events.some((e) => e.event === 'storage.analytics_load' && e.meta?.mode === 'sqlite')).toBe(true);

    await migrated.close();
    const inspect = new DatabaseSync(path.join(dir, 'analytics-executions.db'), { readOnly: true });
    try {
      expect(inspect.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
      const indexes = (inspect.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((r) => r.name);
      expect(indexes).toEqual(expect.arrayContaining(['executions_ts', 'executions_session', 'executions_signature']));
    } finally {
      inspect.close();
    }
  });

  it('quarantines a corrupt analytics-executions.db with backup and rebuilds cleanly from .migrated backup', async () => {
    const dir = tmpDir();
    // Seed a migrated backup and then corrupt the SQLite database file.
    const legacy = openLog(dir, { log, platform: 'win32', release: '10.0', disableSqlite: true });
    await legacy.load();
    legacy.recordTool('s1', tool('t1', 'ls', undefined, 'done'), ctx());
    await legacy.flush();

    const first = openLog(dir, { log, platform: 'win32', release: '10.0' });
    await first.load();
    await first.close();

    // Corrupt analytics-executions.db on disk.
    await fs.writeFile(path.join(dir, 'analytics-executions.db'), 'NOT A VALID SQLITE DATABASE HEADER!!!', 'utf8');

    const events: DiagnosticEventInput[] = [];
    const recovered = openLog(dir, {
      log,
      platform: 'win32',
      release: '10.0',
      diagnostics: { emit: (e) => events.push(e) }
    });
    await recovered.load();
    expect(recovered.storageMode).toBe('sqlite');
    expect(recovered.all().map((r) => r.id)).toEqual(['s1:t1']);
    expect(events.some((e) => e.event === 'storage.analytics_quarantine')).toBe(true);

    const files = await fs.readdir(dir);
    expect(files.some((f) => f.startsWith('analytics-executions.db.corrupt-'))).toBe(true);
  });

  it('falls back to JSONL cleanly when node:sqlite is unavailable', async () => {
    const dir = tmpDir();
    const unavailableHost = new SqliteWorkerHost({ simulateUnavailable: true });
    try {
      const a = new ExecutionLog(dir, { log, worker: unavailableHost, platform: 'win32', release: '10.0' });
      await a.load();
      expect(a.storageMode).toBe('jsonl');
      a.recordTool('s1', tool('t1', 'ls', undefined, 'done'), ctx());
      await a.flush();
      await expect(fs.access(path.join(dir, 'analytics-executions.jsonl'))).resolves.toBeUndefined();

      const b = new ExecutionLog(dir, { log, worker: unavailableHost, platform: 'win32', release: '10.0' });
      await b.load();
      expect(b.storageMode).toBe('jsonl');
      expect(b.all().map((r) => r.id)).toEqual(['s1:t1']);
    } finally {
      await unavailableHost.close();
    }
  });

  it('defers full RAM hydration on large SQLite stores while serving indexed async queries and on-demand hydration', async () => {
    const dir = tmpDir();
    const seed = openLog(dir, { log, platform: 'win32', release: '10.0' });
    await seed.load();
    for (let i = 0; i < 6; i++) {
      seed.recordTool(
        i % 2 === 0 ? 's_even' : 's_odd',
        {
          ...tool(`t${i}`, i === 3 ? 'missing_cmd' : 'ls', i === 3 ? '/usr/bin/bash: line 1: missing_cmd: command not found\n\nCommand exited with code 127' : undefined, i === 3 ? 'error' : 'done'),
          ts: T0 + i * 1000
        },
        ctx({ now: T0 + i * 1000 })
      );
    }
    await seed.close();

    const events: DiagnosticEventInput[] = [];
    const lazy = openLog(dir, {
      log,
      platform: 'win32',
      release: '10.0',
      eagerHydrateLimit: 2,
      diagnostics: { emit: (e) => events.push(e) }
    });
    await lazy.load();
    expect(lazy.storageMode).toBe('sqlite');
    expect(lazy.hydrated).toBe(false);
    expect(lazy.all()).toHaveLength(0);
    expect(lazy.totalRecords).toBe(6);
    expect(lazy.retainedFirstTs()).toBe(T0);

    // Indexed SQLite query works without hydrating the full dataset into main-process RAM.
    const bySig = await lazy.queryAsync({ signature: 'bash | command_not_found | missing_cmd' });
    expect(bySig.map((r) => r.id)).toEqual(['s_odd:t3']);
    const bySession = await lazy.queryAsync({ sessionId: 's_even', limit: 2 });
    expect(bySession.map((r) => r.id)).toEqual(['s_even:t4', 's_even:t2']);
    expect(lazy.hydrated).toBe(false);
    expect(events.some((e) => e.event === 'storage.analytics_query' && e.meta?.mode === 'sqlite')).toBe(true);

    // On-demand hydration loads all retained records for synchronous reports.
    await lazy.ensureHydrated();
    expect(lazy.hydrated).toBe(true);
    expect(lazy.all()).toHaveLength(6);
  });
});
