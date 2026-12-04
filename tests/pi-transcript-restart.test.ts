import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { AnalyticsStore } from '../src/main/analytics';
import { PiAdapter } from '../src/main/harness/pi';
import { createAdapter } from '../src/main/harness/registry';
import { emptyUsage } from '../src/main/models/static-models';
import type { RuntimeResolver } from '../src/main/runtime';
import { SessionManager } from '../src/main/session-manager';
import { defaultSettings, type SettingsStore } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import type { TranscriptItem } from '../src/shared/types';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

async function replay(check: (fixture: {
  feed(event: object): void;
  send(text: string): Promise<void>;
  live(): Promise<TranscriptItem[]>;
  appended(): Promise<TranscriptItem[]>;
  restart(): Promise<TranscriptItem[]>;
  settled(): Promise<void>;
  dispose(): Promise<void>;
  writes: { mock: { calls: Parameters<SessionStore['appendTranscript']>[] } };
  published: TranscriptItem[];
  writesAtTurn: string[][];
  prompts: unknown[];
  goal: () => ReturnType<SessionManager['get']>;
  replaceGoal(): Promise<unknown>;
  stop(): Promise<void>;
  interrupt(): Promise<void>;
  aborts: unknown[];
}) => Promise<void>, goalReplay?: { stats?: Promise<object>; rejectedPrompt?: string; connected?: boolean }) {
  const id = 'pi-replay';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-pi-transcript-'));
  const store = new SessionStore(root);
  const writes = vi.spyOn(store, 'appendTranscript');
  const first = new Set<string>();
  const published: TranscriptItem[] = [];
  const writesAtTurn: string[][] = [];
  const prompts: unknown[] = [];
  const aborts: unknown[] = [];
  let adapter: PiAdapter | undefined;
  vi.mocked(createAdapter).mockImplementation((_harness, ctx) => {
    adapter = new PiAdapter(ctx);
    // Only the subprocess boundary is stubbed: feed the same JSON lines as CLI/SDK RPC.
    vi.spyOn(adapter, 'start').mockResolvedValue();
    if (goalReplay) {
      const pi = adapter;
      if (goalReplay.connected) pi['child'] = { exitCode: 0 } as NonNullable<(typeof pi)['child']>;
      pi['extensionCapabilities'] = new Set(['approvals', 'tools', 'subagents']);
      pi['write'] = (cmd) => {
        if (cmd.type === 'prompt') {
          prompts.push(cmd.message);
          if (cmd.message === goalReplay.rejectedPrompt) {
            pi['handleLine'](JSON.stringify({ type: 'response', id: cmd.id, command: 'prompt', success: false, error: 'Cannot submit a prompt while compaction is in progress.' }));
            return;
          }
        }
        if (cmd.type === 'abort') aborts.push(cmd.type);
        const respond = (data: object) => pi['handleLine'](JSON.stringify({ type: 'response', id: cmd.id, command: cmd.type, success: true, data }));
        if (cmd.type === 'get_session_stats' && goalReplay.stats) void goalReplay.stats.then(respond);
        else respond({});
      };
    } else vi.spyOn(adapter, 'send').mockResolvedValue();
    return adapter;
  });
  const makeManager = (disk: SessionStore) => new SessionManager({
    store: disk, settings: { get: () => defaultSettings() } as SettingsStore,
    runtime: undefined as unknown as RuntimeResolver,
    analytics: { recordUserMessage: vi.fn(), touchSession: vi.fn(), recordToolCall: vi.fn(), recordUsage: vi.fn(), recordTurn: vi.fn() } as unknown as AnalyticsStore,
    getSecret: async () => undefined,
    pushEvent: ({ event }) => {
      if (event.type !== 'item.upsert') return;
      first.add(event.item.id);
      published.push({ ...event.item });
      if (event.item.kind === 'turn') writesAtTurn.push(writes.mock.calls.map(([, item]) => item.id));
    },
    pushSessions: vi.fn(), notify: vi.fn(), log: vi.fn(),
  });
  const manager = makeManager(store);
  const close = async () => {
    await manager.stopAll();
    await manager.flushPendingPersists();
    await store.readTranscript(id);
  };
  try {
    await store.load();
    await store.upsert({
      id, title: 'Pi replay', createdAt: 1, updatedAt: 1, cwd: root, status: 'idle', harnessRef: {},
      config: { harness: 'pi', piRuntime: 'sdk', permissionMode: 'ask', projectRoot: root }, usage: emptyUsage(),
      ...(goalReplay && { goal: { objective: 'Run checks', status: 'active', createdAt: 1, updatedAt: 1, iterations: 0, maxIterations: 3, autoContinue: true } }),
    });
    await manager.send(id, { text: 'go' });
    await check({
      feed: (event) => {
        if (!adapter) throw new Error('Pi adapter not started');
        (adapter as unknown as { handleLine(line: string): void }).handleLine(JSON.stringify(event));
      },
      send: (text) => manager.send(id, { text }),
      live: async () => {
        const items = await manager.transcript(id);
        expect(items.map(({ id }) => id), 'live order is first upsert').toEqual([...first]);
        return items;
      },
      appended: () => store.readTranscript(id),
      restart: async () => {
        await close();
        const reopened = new SessionStore(root);
        await reopened.load();
        return makeManager(reopened).transcript(id);
      },
      settled: async () => {
        const finishing = adapter?.['turnFinishing'];
        if (!finishing) throw new Error('Pi turn did not start finalizing');
        await finishing;
      },
      dispose: async () => { await adapter?.dispose(); },
      writes, writesAtTurn, published, prompts,
      goal: () => manager.get(id),
      replaceGoal: () => manager.goal(id, 'set', { objective: 'Replacement' }),
      stop: () => manager.stop(id),
      interrupt: () => manager.interrupt(id),
      aborts,
    });
  } finally {
    try {
      await close();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
}

const start = { type: 'message_start', message: { role: 'assistant', model: 'fixture', content: [] } };
const call = { id: 'read-1', name: 'read', arguments: { path: 'example.txt' } };
const tool = { type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', toolCall: call, contentIndex: 1 } };
const endTool = { type: 'tool_execution_end', toolCallId: call.id, toolName: call.name, result: { content: [{ type: 'text', text: 'result' }] }, isError: false };
const delta = (type: 'text_delta' | 'thinking_delta', delta: string) => ({ type: 'message_update', assistantMessageEvent: { type, delta } });
const end = (...content: object[]) => ({ type: 'message_end', message: { role: 'assistant', content } });

it('replays a Pi tool-only message without a phantom or reordered assistant row', () => replay(async ({ feed, live, restart, writes }) => {
  feed(start);
  feed(tool);
  feed(end({ type: 'toolCall', ...call }));
  feed(endTool);
  const before = await live();
  const after = await restart();
  // Compare IDs only here: undefined keys must not be able to fail this order assertion.
  expect(after.map(({ id }) => id), 'restart follows first upsert').toEqual(before.map(({ id }) => id));
  expect(before.map(({ kind }) => kind)).toEqual(['user', 'tool']);
  expect(after.at(-1)).toMatchObject({ id: call.id, status: 'done', output: 'result' });
  expect(writes.mock.calls.filter(([, item]) => item.kind === 'assistant')).toHaveLength(0);
}));

it('appends meaningful Pi commentary before the following tool without an extra checkpoint', () => replay(async ({ feed, live, appended, restart, writes }) => {
  feed(start);
  feed(delta('thinking_delta', 'consider the file'));
  feed(tool);
  feed(delta('text_delta', 'after the call'));
  feed(end({ type: 'thinking', thinking: 'consider the file' }, { type: 'toolCall', ...call }, { type: 'text', text: 'after the call' }));
  feed(endTool);
  const before = await live();
  const disk = await appended();
  expect(disk.map(({ kind }) => kind), 'first append follows commentary/tool chronology').toEqual(['user', 'assistant', 'tool', 'assistant']);
  expect(disk.slice(1)).toMatchObject([
    { kind: 'assistant', text: '', thinking: 'consider the file', streaming: false, model: 'fixture' },
    { kind: 'tool', id: call.id, status: 'done', output: 'result' },
    { kind: 'assistant', text: 'after the call', thinking: '', streaming: false, model: 'fixture' },
  ]);
  expect(writes.mock.calls.flatMap(([, item]) => item.kind === 'assistant' ? [item.streaming] : [])).toEqual([false, false]);
  expect(await restart()).toStrictEqual(before);
}));

it('returns the same absent optional keys before and after reload without an ordering difference', () => replay(async ({ send, live, restart }) => {
  await send('continue'); // The first prompt preceded the live adapter; this one uses its overlay.
  const before = await live();
  const after = await restart();
  expect(before.map(({ id }) => id)).toEqual(after.map(({ id }) => id));
  expect(after).toMatchObject([{ kind: 'user', text: 'go' }, { kind: 'user', text: 'continue' }]);
  expect(before, 'live user row uses JSON-compatible optionals').toStrictEqual(after);
  for (const field of ['images', 'files', 'queuedAs']) expect(Object.hasOwn(before[1]!, field)).toBe(false);
}));

// The rich agent event has an outer snapshot; Pi 0.87's compact RPC wire omits it.
const update = (assistantMessageEvent: object, content: object[]) => ({
  type: 'message_update', message: { ...start.message, content }, assistantMessageEvent,
});
const toolBlock = { type: 'toolCall', ...call };
const boundary = (contentIndex: number | undefined, content: object[]) =>
  update({ ...tool.assistantMessageEvent, contentIndex }, content);
const textBlock = (text: string) => ({ type: 'text', text });
const thinkingBlock = (thinking: string) => ({ type: 'thinking', thinking });
const assistant = (text: string, thinking = '') => ({ kind: 'assistant', text, thinking, streaming: false });
const visible = (items: TranscriptItem[]) => items.map((item) => {
  if (item.kind === 'assistant') return { ...assistant(item.text, item.thinking), streaming: item.streaming };
  if (item.kind === 'tool') return { kind: item.kind, id: item.id };
  if (item.kind === 'user') return { kind: item.kind, text: item.text };
  return { kind: item.kind };
});
const userRow = { kind: 'user', text: 'go' };
const toolRow = { kind: 'tool', id: call.id };
const compactUpdate = (assistantMessageEvent: object) => ({ type: 'message_update', assistantMessageEvent });

it.each([
  { kind: 'text', prior: false }, { kind: 'thinking', prior: false },
  { kind: 'text', prior: true }, { kind: 'thinking', prior: true },
] as const)('keeps indexed Pi $kind on its side of an open tool (prior=$prior)', ({ kind, prior }) => replay(async ({ feed, live, appended, restart, settled, writes }) => {
  const marker = 'one indexed marker';
  const block = kind === 'text' ? textBlock(marker) : thinkingBlock(marker);
  const row = kind === 'text' ? assistant(marker) : assistant('', marker);
  const toolIndex = prior ? 1 : 0;
  const contentIndex = prior ? 0 : 1;
  const content = prior ? [block, toolBlock] : [toolBlock, block];
  const expected = prior ? [userRow, row, toolRow] : [userRow, toolRow, row];
  feed(start);
  feed(compactUpdate({ type: 'toolcall_start', contentIndex: toolIndex }));
  feed(compactUpdate({ type: `${kind}_delta`, contentIndex, delta: marker }));
  expect.soft(visible(await live()), 'before publishing the tool').toStrictEqual(prior ? [userRow, { ...row, streaming: true }] : [userRow]);
  if (prior) feed(compactUpdate({ type: `${kind}_end`, contentIndex, content: marker }));
  feed(compactUpdate({ type: 'toolcall_end', contentIndex: toolIndex, toolCall: call }));
  const atBoundary = visible(await live());
  if (prior) expect.soft(atBoundary, 'prior content at tool boundary').toStrictEqual(expected);
  else {
    expect.soft(atBoundary.slice(0, 2), 'tool precedes any later content').toStrictEqual([userRow, toolRow]);
    expect.soft(atBoundary.length).toBeLessThanOrEqual(3);
  }
  if (!prior) feed(compactUpdate({ type: `${kind}_end`, contentIndex, content: marker }));
  feed(end(...content));
  expect.soft(visible(await live()), 'one marker at mixed message end').toStrictEqual(expected);
  expect.soft(visible(await appended()), 'first appends follow visible order').toStrictEqual(expected);
  feed({ type: 'tool_execution_start', toolCallId: call.id, toolName: call.name, args: call.arguments });
  feed(endTool);
  feed(start);
  feed(compactUpdate({ type: 'text_delta', contentIndex: 0, delta: 'follow-up reply' }));
  expect.soft(visible(await live()), 'ordinary reply still streams').toStrictEqual([...expected, { ...assistant('follow-up reply'), streaming: true }]);
  feed(end(textBlock('follow-up reply')));
  feed({ type: 'agent_settled' });
  await settled();
  const before = await live();
  expect.soft(visible(before)).toStrictEqual([...expected, assistant('follow-up reply'), { kind: 'turn' }]);
  expect.soft(before.filter(({ kind }) => kind === 'tool')).toMatchObject([{ id: call.id, status: 'done', output: 'result' }]);
  expect.soft(before.filter(({ kind }) => kind === 'turn')).toMatchObject([{ status: 'completed' }]);
  expect.soft(writes.mock.calls.flatMap(([, item]) => item.kind === 'assistant' ? [item.streaming] : [])).toEqual([false, false]);
  expect(await restart()).toStrictEqual(before);
}));

const indexedUpdate = (type: string, contentIndex: number, fields: object = {}) =>
  compactUpdate({ type, contentIndex, ...fields });
const executeStart = (toolCall: { id: string; name: string; arguments: Record<string, unknown> } = call) => ({ type: 'tool_execution_start', toolCallId: toolCall.id, toolName: toolCall.name, args: toolCall.arguments });
const a4Marker = 'indexed prose exactly once';

it.each([
  { kind: 'text', finalText: '' },
  { kind: 'thinking', finalText: '' },
  { kind: 'text', finalText: 'authoritative text' },
] as const)('settles indexed Pi $kind without a delta (terminal text="$finalText")', ({ kind, finalText }) => replay(async ({ feed, live, appended, restart, settled }) => {
  const marker = 'indexed end only';
  const row = kind === 'text' ? assistant(finalText || marker) : assistant('', marker);
  feed(start);
  feed(indexedUpdate(`${kind}_end`, 0, { content: marker }));
  expect(visible(await live())).toStrictEqual([userRow]);
  // Defensive adapter input: this does not claim that the native serializer drops final content.
  feed(finalText ? end(textBlock(finalText)) : end());
  feed({ type: 'agent_settled' });
  await settled();
  const before = await live();
  expect.soft(visible(before), 'one settled indexed end in the live transcript').toStrictEqual([userRow, row, { kind: 'turn' }]);
  expect.soft(before.at(-1)).toMatchObject({ kind: 'turn', status: 'completed' });
  expect.soft(await appended()).toStrictEqual(before);
  expect(await restart()).toStrictEqual(before);
}));

it('settles indexed Pi ends only before an unpublished tool on an aborted empty snapshot', () => replay(async ({ feed, live, appended, restart, settled }) => {
  feed(start);
  feed(indexedUpdate('text_end', 0, { content: 'safe prefix' }));
  feed(indexedUpdate('toolcall_start', 1));
  feed(indexedUpdate('thinking_end', 2, { content: 'unpublished tail' }));
  expect(visible(await live())).toStrictEqual([userRow]);
  feed({ type: 'message_end', message: { role: 'assistant', stopReason: 'aborted', content: [] } });
  feed({ type: 'agent_settled' });
  await settled();
  const before = await live();
  expect.soft(visible(before), 'only the prefix before the unpublished tool').toStrictEqual([userRow, assistant('safe prefix'), { kind: 'turn' }]);
  expect.soft(before.at(-1)).toMatchObject({ kind: 'turn', status: 'interrupted' });
  expect.soft(await appended()).toStrictEqual(before);
  expect(await restart()).toStrictEqual(before);
}));

it.each(['text', 'thinking'] as const)('A4: keeps %s after a Pi tool whose ID arrives late', (kind) => replay(async ({ feed, live, appended, restart, settled }) => {
  const block = kind === 'text' ? textBlock(a4Marker) : thinkingBlock(a4Marker);
  const row = kind === 'text' ? assistant(a4Marker) : assistant('', a4Marker);
  feed(start);
  feed(indexedUpdate('toolcall_start', 0, { id: '', toolName: call.name }));
  feed(indexedUpdate(`${kind}_delta`, 1, { delta: a4Marker }));
  feed(indexedUpdate('toolcall_delta', 0, { delta: '' }));
  expect(visible(await live())).toStrictEqual([userRow]);
  feed(indexedUpdate('toolcall_end', 0, { toolCall: call }));
  feed(indexedUpdate(`${kind}_end`, 1, { content: a4Marker }));
  feed(end(toolBlock, block));
  feed(executeStart());
  feed(endTool);
  feed({ type: 'agent_settled' });
  await settled();
  const before = await live();
  expect.soft(visible(before), 'one post-tool marker').toStrictEqual([userRow, toolRow, row, { kind: 'turn' }]);
  expect.soft(await appended()).toStrictEqual(before);
  expect.soft(before.filter(({ kind }) => kind === 'tool')).toMatchObject([{ id: call.id, status: 'done' }]);
  expect.soft(before.at(-1)).toMatchObject({ kind: 'turn', status: 'completed' });
  expect(await restart()).toStrictEqual(before);
}));

it('A4: keeps the segment between Pi tools when the first prefix is still closing', () => replay(async ({ feed, live, appended, restart, settled }) => {
  const next = { ...call, id: 'read-2' };
  const prior = 'prior prose';
  feed(start);
  feed(indexedUpdate('text_delta', 0, { delta: prior }));
  feed(indexedUpdate('toolcall_start', 1, { id: call.id }));
  feed(indexedUpdate('text_delta', 2, { delta: a4Marker }));
  feed(indexedUpdate('toolcall_end', 1, { toolCall: call }));
  feed(indexedUpdate('text_end', 0, { content: prior }));
  feed(indexedUpdate('text_end', 2, { content: a4Marker }));
  feed(indexedUpdate('toolcall_start', 3, { id: next.id }));
  feed(indexedUpdate('toolcall_end', 3, { toolCall: next }));
  const rows = [userRow, assistant(prior), toolRow, assistant(a4Marker), { kind: 'tool', id: next.id }];
  expect.soft(visible(await live()), 'one marker between tools before message end').toStrictEqual(rows);
  feed(end(textBlock(prior), toolBlock, textBlock(a4Marker), { type: 'toolCall', ...next }));
  feed(executeStart());
  feed(endTool);
  feed(executeStart(next));
  feed({ ...endTool, toolCallId: next.id });
  feed({ type: 'agent_settled' });
  await settled();
  const before = await live();
  expect.soft(visible(before), 'one marker between tools after message end').toStrictEqual([...rows, { kind: 'turn' }]);
  expect.soft(await appended()).toStrictEqual(before);
  expect.soft(before.filter(({ kind }) => kind === 'tool')).toMatchObject([{ id: call.id, status: 'done' }, { id: next.id, status: 'done' }]);
  expect.soft(before.at(-1)).toMatchObject({ kind: 'turn', status: 'completed' });
  expect(await restart()).toStrictEqual(before);
}));

it('A4: keeps finalized Pi prose after a length-limited tool gets its error row', () => replay(async ({ feed, live, appended, restart, settled }) => {
  feed(start);
  feed(indexedUpdate('toolcall_start', 0, { id: call.id }));
  feed(indexedUpdate('text_delta', 1, { delta: a4Marker }));
  feed(indexedUpdate('text_end', 1, { content: a4Marker }));
  const final = end(toolBlock, textBlock(a4Marker));
  feed({ ...final, message: { ...final.message, stopReason: 'length' } });
  expect(visible(await live())).toStrictEqual([userRow]);
  feed(executeStart());
  feed({ ...endTool, isError: true });
  // Pi continues the loop after reporting the failed call, without executing its implementation.
  feed(start);
  feed(indexedUpdate('text_delta', 0, { delta: 'ordinary follow-up' }));
  feed(end(textBlock('ordinary follow-up')));
  expect(visible(await live()).filter(({ kind }) => kind === 'turn')).toHaveLength(0);
  feed({ type: 'agent_settled' });
  await settled();
  const before = await live();
  expect.soft(visible(before), 'finalized marker after the late tool').toStrictEqual([userRow, toolRow, assistant(a4Marker), assistant('ordinary follow-up'), { kind: 'turn' }]);
  expect.soft(await appended()).toStrictEqual(before);
  expect.soft(before.filter(({ kind }) => kind === 'tool')).toMatchObject([{ id: call.id, status: 'error' }]);
  expect.soft(before.at(-1)).toMatchObject({ kind: 'turn', status: 'completed' });
  expect(await restart()).toStrictEqual(before);
}));

it('A4: recovers each final segment without moving tools published out of slot order', () => replay(async ({ feed, live, restart, settled }) => {
  const next = { ...call, id: 'read-2' };
  const nextRow = { kind: 'tool', id: next.id };
  feed(start);
  feed(indexedUpdate('text_delta', 0, { delta: 'prior' }));
  feed(indexedUpdate('toolcall_start', 1, { id: call.id }));
  feed(indexedUpdate('text_delta', 2, { delta: a4Marker }));
  feed(indexedUpdate('toolcall_start', 3, { id: next.id }));
  feed(indexedUpdate('thinking_delta', 4, { delta: 'tail' }));
  feed(indexedUpdate('toolcall_end', 3, { toolCall: next }));
  expect(visible(await live())).toStrictEqual([userRow, assistant('prior'), nextRow]);
  feed(indexedUpdate('toolcall_end', 1, { toolCall: call }));
  feed(end(textBlock('prior finalized'), toolBlock, textBlock(a4Marker), { type: 'toolCall', ...next }, thinkingBlock('tail')));
  feed(endTool);
  feed({ ...endTool, toolCallId: next.id });
  feed({ type: 'agent_settled' });
  await settled();
  const before = await live();
  expect(visible(before)).toStrictEqual([userRow, assistant('prior finalized'), nextRow, toolRow, assistant(a4Marker), assistant('', 'tail'), { kind: 'turn' }]);
  expect(before.filter(({ kind }) => kind === 'tool')).toMatchObject([{ id: next.id, status: 'done' }, { id: call.id, status: 'done' }]);
  expect(await restart()).toStrictEqual(before);
}));

it.each([
  { lane: 'reversed', reversed: true }, { lane: 'normal', reversed: false },
])('keeps recovered Pi prose in source order with $lane tool ends', ({ reversed }) => replay(async ({ feed, live, appended, restart, settled }) => {
  const [a, b, c] = ['a', 'b', 'c'].map((id) => ({ id: `call_${id}|fc_${id}`, name: 'fixture_tool', arguments: {} }));
  const firstTwo = reversed ? [b, a] : [a, b];
  const asTool = ({ id }: typeof a) => ({ kind: 'tool', id });
  const asBlock = (toolCall: typeof a) => ({ type: 'toolCall', ...toolCall });
  const earlier = 'EARLIER_PROSE';
  const later = 'LATER_PROSE';
  feed(start);
  // Pi 0.87 Responses compact wire: only the earlier text gets a delta.
  feed(indexedUpdate('toolcall_start', 0));
  feed(indexedUpdate('toolcall_start', 1));
  for (const toolCall of firstTwo) feed(indexedUpdate('toolcall_end', toolCall === a ? 0 : 1, { toolCall }));
  feed(indexedUpdate('text_start', 2));
  feed(indexedUpdate('text_delta', 2, { delta: earlier }));
  feed(indexedUpdate('text_end', 2, { content: earlier }));
  feed(indexedUpdate('toolcall_start', 3));
  feed(indexedUpdate('toolcall_end', 3, { toolCall: c }));
  feed(indexedUpdate('text_start', 4));
  feed(indexedUpdate('text_end', 4, { content: later }));
  const tools = firstTwo.map(asTool);
  const prefix = reversed ? [userRow, ...tools, asTool(c)] : [userRow, ...tools, assistant(earlier), asTool(c)];
  expect(visible(await live()), 'published rows before final reconciliation').toStrictEqual(prefix);
  feed(end(asBlock(a), asBlock(b), textBlock(earlier), asBlock(c), textBlock(later)));
  for (const toolCall of [a, b, c]) {
    feed(executeStart(toolCall));
    feed({ ...endTool, toolCallId: toolCall.id, toolName: toolCall.name });
  }
  feed({ type: 'agent_settled' });
  await settled();
  const before = await live();
  expect.soft(visible(before), 'published prefix followed by recovered prose in source order').toStrictEqual([
    ...prefix, ...(reversed ? [assistant(earlier)] : []), assistant(later), { kind: 'turn' },
  ]);
  expect.soft(before.filter(({ kind }) => kind === 'tool')).toMatchObject([...firstTwo, c].map(({ id }) => ({ id, status: 'done' })));
  expect.soft(before.at(-1)).toMatchObject({ kind: 'turn', status: 'completed' });
  expect.soft(await appended()).toStrictEqual(before);
  expect(await restart()).toStrictEqual(before);
}));

it('appends earlier Pi prose before releasing a held tail on a partial snapshot', () => replay(async ({ feed, live, appended, restart, settled }) => {
  const second = { ...call, id: 'read-2' };
  const third = { ...call, id: 'read-3' };
  feed(start);
  feed(indexedUpdate('text_end', 0, { content: 'earlier' }));
  feed(indexedUpdate('toolcall_start', 1, { id: call.id }));
  feed(indexedUpdate('toolcall_start', 2, { id: second.id }));
  feed(indexedUpdate('toolcall_end', 2, { toolCall: second }));
  feed(indexedUpdate('toolcall_end', 1, { toolCall: call }));
  feed(indexedUpdate('toolcall_start', 3, { id: third.id }));
  feed(indexedUpdate('text_delta', 4, { delta: 'later' }));
  feed(compactUpdate({ type: 'toolcall_end', toolCall: third }));
  const prefix = [userRow, { kind: 'tool', id: second.id }, toolRow, { kind: 'tool', id: third.id }];
  expect(visible(await live())).toStrictEqual(prefix);
  const final = end(textBlock('earlier'), toolBlock, { type: 'toolCall', ...second }, { type: 'toolCall', ...third });
  feed({ ...final, message: { ...final.message, stopReason: 'aborted' } });
  for (const { id } of [second, call, third]) feed({ ...endTool, toolCallId: id });
  feed({ type: 'agent_settled' });
  await settled();
  const before = await live();
  expect.soft(visible(before)).toStrictEqual([...prefix, assistant('earlier'), assistant('later'), { kind: 'turn' }]);
  expect.soft(before.at(-1)).toMatchObject({ kind: 'turn', status: 'interrupted' });
  expect.soft(await appended()).toStrictEqual(before);
  expect(await restart()).toStrictEqual(before);
}));

it.each([
  { lane: 'both authoritative blocks', content: [thinkingBlock('plan'), textBlock('answer')], expected: assistant('answer', 'plan') },
  { lane: 'only a cached end', content: [], expected: assistant('cached tail') },
])('recovers Pi prose once when the tool slot shifts: $lane', ({ content, expected }) => replay(async ({ feed, live, appended, restart }) => {
  feed(start);
  feed(tool); // Compact update puts the tool at index 1; the closing snapshot puts it at 0.
  feed(indexedUpdate('text_end', 2, { content: 'cached tail' }));
  feed(end(toolBlock, ...content));
  feed(endTool);
  const before = await live();
  expect.soft(visible(before)).toStrictEqual([userRow, toolRow, expected]);
  expect.soft(await appended()).toStrictEqual(before);
  expect(await restart()).toStrictEqual(before);
}));

it.each([
  { name: 'no verified prefix', safePrefix: false, laterOpen: false },
  { name: 'verified cached prefix', safePrefix: true, laterOpen: false },
  { name: 'verified cached prefix and a later open tool', safePrefix: true, laterOpen: true },
])('uses update bounds when a shifted partial snapshot omits an open tool: $name', ({ safePrefix, laterOpen }) => replay(async ({ feed, live, restart }) => {
  const first = { ...call, id: 'first' };
  const pending = { ...call, id: 'not-published' };
  feed(start);
  feed(indexedUpdate('toolcall_end', 0, { toolCall: first }));
  feed(indexedUpdate('toolcall_end', 2, { toolCall: call }));
  if (safePrefix) feed(indexedUpdate('text_end', 3, { content: 'known prefix' }));
  feed(indexedUpdate('toolcall_start', 4, { id: pending.id }));
  feed(indexedUpdate('text_delta', 5, { delta: 'unverified tail' }));
  const later = { ...call, id: 'later-open' };
  if (laterOpen) feed(indexedUpdate('toolcall_start', 6, { id: later.id }));
  feed(end(toolBlock, ...(safePrefix ? [] : [textBlock('unverified tail')]), ...(laterOpen ? [{ type: 'toolCall', ...later }] : [])));
  const before = await live();
  expect.soft(visible(before)).toStrictEqual([
    userRow, { kind: 'tool', id: first.id }, toolRow, ...(safePrefix ? [assistant('known prefix')] : []),
  ]);
  expect(await restart()).toStrictEqual(before);
}));

it.each(['new message', 'settlement', 'disposal'])('A4: drops the unclaimed length tail on %s', (boundary) => replay(async ({ feed, live, restart, settled, dispose }) => {
  feed(start);
  feed(indexedUpdate('toolcall_start', 0, { id: call.id }));
  feed(indexedUpdate('text_end', 1, { content: a4Marker }));
  const final = end(toolBlock, textBlock(a4Marker));
  feed({ ...final, message: { ...final.message, stopReason: 'length' } });
  expect(visible(await live())).toStrictEqual([userRow]);
  if (boundary === 'disposal') await dispose();
  else if (boundary === 'settlement') {
    feed({ type: 'agent_settled' });
    await settled();
  } else {
    feed(start);
    feed(end(textBlock('new reply')));
  }
  feed(executeStart());
  feed({ ...endTool, isError: true });
  const before = await live();
  expect(visible(before)).toStrictEqual(boundary === 'disposal' ? [userRow] :
    [userRow, boundary === 'settlement' ? { kind: 'turn' } : assistant('new reply'), toolRow]);
  expect(await restart()).toStrictEqual(before);
}));

it('releases Pi content between two open tools without exposing the second tail early', () => replay(async ({ feed, live, restart }) => {
  const nextCall = { ...call, id: 'read-2' };
  const nextTool = { type: 'toolCall', ...nextCall };
  feed(start);
  feed(compactUpdate({ type: 'toolcall_start', contentIndex: 0, id: call.id }));
  feed(compactUpdate({ type: 'toolcall_start', contentIndex: 2, id: nextCall.id }));
  feed(compactUpdate({ type: 'text_delta', contentIndex: 1, delta: 'between' }));
  feed(compactUpdate({ type: 'thinking_delta', contentIndex: 3, delta: 'partial' }));
  feed(compactUpdate({ type: 'text_end', contentIndex: 1, content: 'between' }));
  expect.soft(visible(await live())).toStrictEqual([userRow]);
  const firstEnd = compactUpdate({ type: 'toolcall_end', contentIndex: 0, toolCall: call });
  feed(firstEnd);
  feed(firstEnd);
  feed(compactUpdate({ type: 'toolcall_start', contentIndex: 0, id: call.id }));
  feed({ type: 'tool_execution_start', toolCallId: call.id, toolName: call.name, args: call.arguments });
  expect.soft(visible(await live())).toStrictEqual([userRow, toolRow, { ...assistant('between'), streaming: true }]);
  feed(compactUpdate({ type: 'toolcall_end', contentIndex: 2, toolCall: nextCall }));
  feed(update({ type: 'thinking_delta', contentIndex: 3, delta: ' reasoning' }, [toolBlock, textBlock('between'), nextTool]));
  const prefix = [userRow, toolRow, assistant('between'), { kind: 'tool', id: nextCall.id }];
  expect.soft(visible(await live())).toStrictEqual([...prefix, { ...assistant('', 'partial reasoning'), streaming: true }]);
  feed(end(toolBlock, textBlock('between'), nextTool, thinkingBlock('final reasoning'), thinkingBlock('end-only thinking')));
  const before = await live();
  expect.soft(visible(before)).toStrictEqual([...prefix, assistant('', 'final reasoning\nend-only thinking')]);
  expect(await restart()).toStrictEqual(before);
}));

it('recovers deferred Pi content only after a final snapshot verifies an unindexed boundary', () => replay(async ({ feed, live, restart }) => {
  feed(start);
  feed(compactUpdate({ type: 'toolcall_start', contentIndex: 0 }));
  feed(compactUpdate({ type: 'text_delta', contentIndex: 1, delta: 'deferred tail' }));
  feed(compactUpdate({ type: 'toolcall_end', toolCall: call }));
  expect.soft(visible(await live())).toStrictEqual([userRow, toolRow]);
  feed(end(toolBlock, textBlock('deferred tail')));
  const before = await live();
  expect.soft(visible(before)).toStrictEqual([userRow, toolRow, assistant('deferred tail')]);
  expect(await restart()).toStrictEqual(before);
}));

it('does not carry a deferred Pi block past an interrupted message with no published tool', () => replay(async ({ feed, live, restart, settled }) => {
  feed(start);
  feed(compactUpdate({ type: 'toolcall_start', contentIndex: 0, id: call.id }));
  feed(compactUpdate({ type: 'text_delta', contentIndex: 1, delta: 'unpublished' }));
  feed({ type: 'message_end', message: { role: 'assistant', stopReason: 'aborted', content: [toolBlock, textBlock('unpublished')] } });
  feed({ type: 'agent_settled' });
  await settled();
  feed(start);
  feed(compactUpdate({ type: 'text_delta', contentIndex: 1, delta: 'next message' }));
  expect.soft(visible(await live())).toStrictEqual([userRow, { kind: 'turn' }, { ...assistant('next message'), streaming: true }]);
  feed(end(textBlock('next message')));
  const before = await live();
  expect.soft(visible(before)).toStrictEqual([userRow, { kind: 'turn' }, assistant('next message')]);
  expect(before[1]).toMatchObject({ kind: 'turn', status: 'interrupted' });
  expect(await restart()).toStrictEqual(before);
}));

it.each([
  { name: 'orders end-only thinking', streamed: '', lane: 'agent snapshot' },
  { name: 'retains streamed and end-only thinking', streamed: 'synthetic ordinary thinking', lane: 'agent snapshot' },
  { name: 'orders end-only thinking', streamed: '', lane: 'compact RPC' },
  { name: 'retains streamed and end-only thinking', streamed: 'synthetic ordinary thinking', lane: 'compact RPC' },
])('$name before the following Pi tool ($lane)', ({ streamed, lane }) => replay(async ({ feed, live, appended, restart, writes }) => {
  const placeholder = '[synthetic redacted thinking placeholder]';
  const prefix = streamed ? [thinkingBlock(streamed)] : [];
  const redacted = { ...thinkingBlock(placeholder), redacted: true };
  const beforeTool = [...prefix, redacted];
  const content = [...beforeTool, toolBlock];
  const expected = [userRow, assistant('', streamed ? `${streamed}\n${placeholder}` : placeholder), toolRow];
  const emitUpdate = (event: object, blocks: object[]) => feed(lane === 'compact RPC'
    ? { type: 'message_update', assistantMessageEvent: event }
    : update(event, blocks));
  feed(start);
  if (streamed) {
    emitUpdate({ type: 'thinking_delta', contentIndex: 0, delta: streamed }, prefix);
    emitUpdate({ type: 'thinking_end', contentIndex: 0, content: streamed }, prefix);
  }
  emitUpdate({ type: 'thinking_end', contentIndex: prefix.length, content: placeholder }, beforeTool);
  emitUpdate({ type: 'toolcall_end', contentIndex: beforeTool.length, toolCall: call }, content);
  expect.soft(visible(await live()), 'ordered content at tool boundary').toStrictEqual(expected);
  expect.soft(visible(await appended()), 'ordered first appends at tool boundary').toStrictEqual(expected);
  feed(end(...content));
  feed({ type: 'tool_execution_start', toolCallId: call.id, toolName: call.name, args: call.arguments });
  feed(endTool);
  const before = await live();
  expect.soft(visible(before), 'ordered live content after completion').toStrictEqual(expected);
  // Count before teardown: the existing dirty flush can re-append the settled value.
  expect.soft(writes.mock.calls.flatMap(([, item]) => item.kind === 'assistant' ? [item.streaming] : [])).toEqual([false]);
  const after = await restart();
  expect.soft(visible(after), 'ordered content after restart').toStrictEqual(expected);
  expect(after).toStrictEqual(before);
}));

it('uses the current Pi segment across multiple tools and keeps the final-only tail', () => replay(async ({ feed, live, restart }) => {
  const nextCall = { ...call, id: 'read-2' };
  const nextTool = { type: 'toolCall', ...nextCall };
  const first = [textBlock('first complete text'), toolBlock];
  const second = [...first, textBlock('second complete text'), nextTool];
  const full = [...second, thinkingBlock('final complete thinking')];
  feed(start);
  feed({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: 'first complete text' } });
  feed(tool); // Compact RPC: the first text is known only from its indexed end event.
  feed(update({ type: 'text_delta', contentIndex: 2, delta: 'second' }, [...first, textBlock('second')]));
  feed(boundary(1, first)); // Repeated announcement must not close the second segment.
  feed(update({ type: 'text_end', contentIndex: 2, content: 'second complete text' }, second.slice(0, 3)));
  feed(update({ type: 'toolcall_end', contentIndex: 3, toolCall: nextCall }, second));
  const atSecondTool = [userRow, assistant('first complete text'), toolRow, assistant('second complete text'), { kind: 'tool', id: nextCall.id }];
  expect(visible(await live())).toStrictEqual(atSecondTool);
  feed(update({ type: 'text_delta', contentIndex: 2, delta: 'replayed settled text' }, second));
  feed(end(...full));
  feed(end(...full)); // A repeated final snapshot must not lift settled prefix into a new row.
  const before = await live();
  expect(visible(before)).toStrictEqual([...atSecondTool, assistant('', 'final complete thinking')]);
  expect(await restart()).toStrictEqual(before);
}));

it.each([
  { name: 'missing', index: undefined, snapshot: [textBlock('not yet settled'), toolBlock] },
  { name: 'negative', index: -1, snapshot: [textBlock('not yet settled'), toolBlock] },
  { name: 'fractional', index: 0.5, snapshot: [textBlock('not yet settled'), toolBlock] },
  { name: 'out-of-range on a partial snapshot', index: 1, snapshot: [textBlock('not yet settled')] },
  { name: 'mismatched block', index: 0, snapshot: [{ ...toolBlock, id: 'different' }, toolBlock] },
])('keeps streamed content at a $name Pi boundary and recovers a verified tail', ({ index, snapshot }) => replay(async ({ feed, live, restart }) => {
  feed(start);
  feed(delta('text_delta', 'already streamed'));
  feed(boundary(index, snapshot));
  const prefix = [userRow, assistant('already streamed'), toolRow];
  expect(visible(await live())).toStrictEqual(prefix);
  feed(end(textBlock('already streamed'), toolBlock, textBlock('tail only in final snapshot')));
  const before = await live();
  expect(visible(before)).toStrictEqual([...prefix, assistant('tail only in final snapshot')]);
  expect(await restart()).toStrictEqual(before);
}));

it('does not guess a Pi tail when neither snapshot identifies the tool boundary', () => replay(async ({ feed, live, restart }) => {
  feed(start);
  feed(boundary(undefined, []));
  feed(delta('text_delta', 'streamed tail'));
  feed(end(textBlock('unpositioned prefix'), textBlock('streamed tail')));
  const before = await live();
  expect(visible(before)).toStrictEqual([userRow, toolRow, assistant('streamed tail')]);
  expect(await restart()).toStrictEqual(before);
}));

// Relevant fields frozen from the reviewed Pi 0.87 Responses parser + compact RPC replay.
// The tool closes before the earlier text; only the later text arrives as a delta.
const goalTool = { type: 'toolCall', id: 'call_check|fc_check', name: 'fixture_tool', arguments: {} };
const earlyToken = 'Prior draft: GOAL_COMPLETE';
const laterFailure = 'Checks failed; work remains.';
const finalToken = 'Final: checks passed.\nGOAL_COMPLETE';
const goalMessageEnd = (stopReason: string, ...content: object[]) => ({
  type: 'message_end', message: { role: 'assistant', model: 'offline-goal', content, stopReason },
});
const goalStart = { ...start, message: { ...start.message, model: 'offline-goal' } };
const goalWire = (early: string, late: string, followup?: string) => [
  goalStart,
  indexedUpdate('text_start', 0, {}),
  indexedUpdate('toolcall_start', 1, { id: goalTool.id, toolName: goalTool.name }),
  indexedUpdate('toolcall_end', 1, { toolCall: goalTool }),
  indexedUpdate('text_end', 0, { content: early }),
  indexedUpdate('text_start', 2, {}),
  indexedUpdate('text_delta', 2, { delta: late }),
  indexedUpdate('text_end', 2, { content: late }),
  goalMessageEnd('toolUse', textBlock(early), goalTool, textBlock(late)),
  executeStart(goalTool),
  { ...endTool, toolCallId: goalTool.id, toolName: goalTool.name },
  goalStart,
  ...(followup ? [
    indexedUpdate('text_start', 0, {}),
    indexedUpdate('text_delta', 0, { delta: followup }),
    indexedUpdate('text_end', 0, { content: followup }),
    goalMessageEnd('stop', textBlock(followup)),
  ] : [
    indexedUpdate('thinking_start', 0, {}),
    indexedUpdate('thinking_end', 0, { content: 'Review the result.' }),
    goalMessageEnd('stop', thinkingBlock('Review the result.')),
  ]),
];

const goalReplay = async (check: Parameters<typeof replay>[0], options: NonNullable<Parameters<typeof replay>[1]> = {}) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try { await replay(check, options); } finally { vi.useRealTimers(); }
};

it.each([
  { name: 'earlier-only token', early: earlyToken, late: laterFailure, followup: undefined, status: 'active', continuations: 1 },
  { name: 'later-only token', early: 'Still working.', late: 'Verified.\nGOAL_COMPLETE', followup: undefined, status: 'complete', continuations: 0 },
  { name: 'final prose control', early: earlyToken, late: laterFailure, followup: finalToken, status: 'complete', continuations: 0 },
])('Pi Goal wire: $name', ({ early, late, followup, status, continuations }) => goalReplay(async ({
  feed, settled, live, appended, restart, published, writesAtTurn, prompts, goal,
}) => {
  goalWire(early, late, followup).forEach(feed);
  feed({ type: 'agent_settled' });
  await settled();
  const rows = await live();
  const info = rows.filter((item) => item.kind === 'info');
  const assistants = rows.filter((item) => item.kind === 'assistant');
  expect(assistants.map(({ text, thinking }) => [text, thinking])).toEqual([[late, ''], [early, ''], [followup ?? '', followup ? '' : 'Review the result.']]);
  const [later, earlier, tail] = assistants;
  const turn = rows.find((item) => item.kind === 'turn');
  expect(turn).toMatchObject({ status: 'completed' });
  const user = rows[0];
  const toolUpserts = published.filter((item) => item.kind === 'tool');
  expect(toolUpserts).toMatchObject([{ id: goalTool.id, status: 'running' }, { id: goalTool.id, status: 'done' }]);
  const [toolRunning, toolDone] = toolUpserts;
  // The existing synchronous Goal notice publishes before the turn, but is appended after it.
  const infoIds = info.map(({ id }) => id);
  expect(rows.map(({ id }) => id)).toEqual([user.id, goalTool.id, later.id, earlier.id, tail.id, ...infoIds, turn?.id]);
  const terminal = (items: TranscriptItem[]) => items.filter((item) => item.kind !== 'assistant' || !item.streaming);
  expect(terminal(published).map(({ id }) => id)).toEqual([user.id, toolRunning.id, later.id, earlier.id, toolDone.id, tail.id, ...info.map(({ id }) => id), turn?.id]);
  expect(writesAtTurn).toEqual([[user.id, toolRunning.id, later.id, earlier.id, toolDone.id, tail.id, turn?.id, ...infoIds]]);
  const disk = await appended();
  expect(disk).toEqual([...rows.filter((item) => item.kind !== 'info'), ...info]);
  expect.soft(goal()?.goal?.status, 'Goal status follows source-latest eligible prose').toBe(status);
  expect.soft(goal()?.goal?.iterations, 'exact continuation schedule count').toBe(continuations);
  await vi.advanceTimersByTimeAsync(6_500);
  if (goal()?.goal?.iterations) await expect.poll(() => prompts.length).toBe(2);
  expect.soft(prompts, 'actual Pi prompt writes').toEqual(continuations ? ['go', expect.stringContaining('Goal check-in 1/3')] : ['go']);
  expect(await restart()).toEqual(await appended());
}));

it.each([
  { name: 'preserve token', prefix: finalToken, failed: '', status: 'complete', sends: 0 },
  { name: 'no token control', prefix: laterFailure, failed: '', status: 'active', sends: 1 },
  { name: 'ignore failed token', prefix: laterFailure, failed: 'Partial.\nGOAL_COMPLETE', status: 'active', sends: 1 },
])('Pi Goal reply lifetime: $name across retry', ({ prefix, failed, status, sends }) => goalReplay(async ({
  feed, settled, live, appended, restart, published, writesAtTurn, goal, prompts,
}) => {
  feed({ type: 'agent_start' });
  feed(goalStart);
  feed(indexedUpdate('text_start', 0, {}));
  feed(indexedUpdate('text_delta', 0, { delta: prefix }));
  feed(indexedUpdate('text_end', 0, { content: prefix }));
  feed(indexedUpdate('toolcall_start', 1, { id: goalTool.id, toolName: goalTool.name }));
  feed(indexedUpdate('toolcall_end', 1, { toolCall: goalTool }));
  feed(goalMessageEnd('toolUse', textBlock(prefix), goalTool));
  feed(executeStart(goalTool));
  feed({ ...endTool, toolCallId: goalTool.id, toolName: goalTool.name });
  feed(goalStart);
  if (failed) feed(indexedUpdate('text_delta', 0, { delta: failed }));
  const error = goalMessageEnd('error', ...(failed ? [textBlock(failed)] : []));
  feed({ ...error, message: { ...error.message, errorMessage: 'overloaded' } });
  feed({ type: 'agent_end', willRetry: true });
  feed({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: 'overloaded' });
  expect(published.filter(({ kind }) => kind === 'turn')).toEqual([]);
  feed({ type: 'agent_start' });
  feed(goalStart);
  feed(indexedUpdate('thinking_start', 0, {}));
  feed(indexedUpdate('thinking_end', 0, { content: 'No prose on this turn.' }));
  feed(goalMessageEnd('stop', thinkingBlock('No prose on this turn.')));
  feed({ type: 'auto_retry_end', success: true, attempt: 1 });
  feed({ type: 'agent_end', willRetry: false });
  feed({ type: 'agent_settled' });
  await settled();

  const rows = await live();
  const assistants = rows.filter((item): item is Extract<TranscriptItem, { kind: 'assistant' }> => item.kind === 'assistant');
  expect(assistants.map(({ text, thinking }) => [text, thinking]))
    .toEqual([[prefix, ''], ...(failed ? [[failed, '']] : []), ['', 'No prose on this turn.']]);
  expect(rows.filter(({ kind }) => kind !== 'info').map(({ kind }) => kind))
    .toEqual(['user', 'assistant', 'tool', ...(failed ? ['assistant'] : []), 'assistant', 'turn']);
  expect(rows.at(-1)).toMatchObject({ kind: 'turn', status: 'completed' });
  const toolRows = published.filter(({ kind }) => kind === 'tool');
  expect(toolRows).toMatchObject([{ id: goalTool.id, status: 'running' }, { id: goalTool.id, status: 'done' }]);
  const retryNotice = rows.find((item) => item.kind === 'info' && item.text === 'Retrying (1/3): overloaded');
  expect(rows[failed ? 4 : 3]).toMatchObject({ kind: 'info', text: 'Retrying (1/3): overloaded' });
  const goalNotices = rows.filter((item) => item.kind === 'info' && item !== retryNotice);
  const diskOrder = rows.filter((item) => !goalNotices.includes(item)).concat(goalNotices);
  expect(await appended()).toEqual(diskOrder);
  const ids = diskOrder.map(({ id }) => id);
  expect(writesAtTurn).toEqual([[...ids.slice(0, 3), goalTool.id, ...ids.slice(3)]]);
  expect(published.filter((item) => item.kind !== 'assistant' || !item.streaming).map(({ id }) => id))
    .toEqual([...rows.slice(0, 3).map(({ id }) => id), goalTool.id, ...rows.slice(3).map(({ id }) => id)]);
  expect.soft(goal()?.goal, 'Goal follows eligible prose across retry').toMatchObject({ status, iterations: sends });
  await vi.advanceTimersByTimeAsync(6_500);
  if (goal()?.goal?.iterations) await expect.poll(() => prompts.length).toBe(2);
  expect.soft(prompts, 'actual Pi prompt writes').toEqual(sends ? ['go', expect.stringContaining('Goal check-in 1/3')] : ['go']);
  expect(await restart()).toEqual(await appended());
}));

it('Pi Goal reply lifetime: Interrupt during stats does not discard a settled reply or abort a newer run', () => {
  const stats = Promise.withResolvers<object>();
  return goalReplay(async ({ feed, settled, interrupt, goal, prompts, aborts, published }) => {
    feed({ type: 'agent_start' });
    feed(goalStart);
    feed(goalMessageEnd('stop', textBlock(finalToken)));
    feed({ type: 'agent_settled' });
    // An extension may start a new run while the app is still awaiting stats for the old one.
    feed({ type: 'agent_start' });
    expect(published.filter(({ kind }) => kind === 'turn')).toEqual([]);
    const interrupted = interrupt();
    const finishing = settled();
    stats.resolve({});
    await interrupted;
    await finishing;
    expect(published.filter(({ kind }) => kind === 'turn')).toMatchObject([{ status: 'completed' }]);
    expect.soft(goal()?.goal, 'settled reply is authoritative').toMatchObject({ status: 'complete', iterations: 0 });
    expect.soft(aborts, 'do not abort the extension run').toEqual([]);
    await vi.advanceTimersByTimeAsync(6_500);
    expect(prompts).toEqual(['go']);
  }, { stats: stats.promise, connected: true });
});

it('Pi Goal reply lifetime: an extension run after prompt rejection owns fresh reply selection', () => goalReplay(async ({
  feed, settled, send, goal, prompts, published,
}) => {
  feed(goalStart);
  feed(goalMessageEnd('aborted', textBlock('Interrupted')));
  feed({ type: 'agent_settled' });
  await settled();
  await expect(send('reject this prompt')).rejects.toThrow('Cannot submit a prompt while compaction is in progress.');
  expect(published.filter(({ kind }) => kind === 'turn')).toMatchObject([{ status: 'interrupted' }]);
  feed({ type: 'agent_start' });
  feed(goalStart);
  feed(goalMessageEnd('stop', textBlock(finalToken)));
  feed({ type: 'agent_settled' });
  await settled();
  expect(published.filter(({ kind }) => kind === 'turn')).toMatchObject([{ status: 'interrupted' }, { status: 'completed' }]);
  expect.soft(goal()?.goal, 'extension run can select its own prose').toMatchObject({ status: 'complete', iterations: 0 });
  await vi.advanceTimersByTimeAsync(6_500);
  if (goal()?.goal?.iterations) await expect.poll(() => prompts.length).toBe(3);
  expect(prompts).toEqual(['go', 'reject this prompt']);
}, { rejectedPrompt: 'reject this prompt' }));

it.each(['snapshot', 'anonymous update', 'unmapped snapshot tool'] as const)('does not accept a Pi Goal reply across a %s boundary', (boundary) => goalReplay(async ({ feed, settled, goal, live }) => {
  feed(goalStart);
  const pending = { ...goalTool, id: 'unpublished' };
  feed(indexedUpdate('toolcall_end', 0, { toolCall: goalTool }));
  if (boundary === 'snapshot') {
    feed(indexedUpdate('text_delta', 1, { delta: finalToken }));
    feed(goalMessageEnd('toolUse', pending, goalTool, textBlock(finalToken)));
  } else if (boundary === 'anonymous update') {
    feed(indexedUpdate('toolcall_start', 1, { id: '' }));
    feed(goalMessageEnd('toolUse', thinkingBlock('before'), goalTool, textBlock(finalToken)));
  } else {
    feed(indexedUpdate('text_end', 2, { content: finalToken }));
    feed(indexedUpdate('toolcall_start', 3, { id: 'omitted-open' }));
    feed(goalMessageEnd('toolUse', thinkingBlock('before'), goalTool, pending, textBlock(finalToken)));
  }
  feed(goalStart);
  feed(goalMessageEnd('stop', thinkingBlock('No eligible prose.')));
  feed({ type: 'agent_settled' });
  await settled();
  expect.soft(goal()?.goal).toMatchObject({ status: 'active', iterations: 1 });
  if (boundary !== 'snapshot') expect((await live()).filter((item) => item.kind === 'assistant').map((item) => item.text)).not.toContain(finalToken);
}));

it.each([
  { lane: 'unindexed close with omitted open tool', completes: false },
  { lane: 'already-streamed text after unknown snapshot tool', completes: false },
  { lane: 'cached prefix before omitted and mapped later tools', completes: true },
  { lane: 'authoritative prefix before unknown snapshot tool', completes: true },
  { lane: 'plain whole reply', completes: true },
] as const)('Pi combined boundary: $lane', ({ lane, completes }) => goalReplay(async ({
  feed, settled, goal, prompts, live, published, writes, writesAtTurn, appended, restart,
}) => {
  const first = { ...goalTool, id: 'first' };
  const pending = { ...goalTool, id: 'not-published' };
  const later = { ...goalTool, id: 'later-open' };
  const unindexed = lane === 'unindexed close with omitted open tool';
  const cached = lane === 'cached prefix before omitted and mapped later tools';
  const plain = lane === 'plain whole reply';
  const streamed = lane === 'already-streamed text after unknown snapshot tool';
  feed(goalStart);
  if (unindexed) {
    feed(indexedUpdate('toolcall_end', 0, { toolCall: first }));
    feed(compactUpdate({ type: 'toolcall_end', toolCall: goalTool }));
    feed(indexedUpdate('toolcall_start', 2, { id: pending.id }));
    feed(indexedUpdate('text_delta', 3, { delta: finalToken }));
  } else if (!plain) {
    if (cached) feed(indexedUpdate('toolcall_end', 0, { toolCall: first }));
    feed(indexedUpdate('toolcall_end', 2, { toolCall: goalTool }));
    if (cached) {
      feed(indexedUpdate('text_end', 3, { content: finalToken }));
      feed(indexedUpdate('toolcall_start', 4, { id: pending.id }));
      feed(indexedUpdate('text_delta', 5, { delta: 'unverified tail' }));
      feed(indexedUpdate('toolcall_start', 6, { id: later.id }));
    } else feed(indexedUpdate('text_delta', 3, { delta: finalToken }));
  }
  const before = await live();
  if (plain) feed(goalMessageEnd('stop', textBlock(finalToken)));
  else if (unindexed) feed(goalMessageEnd('toolUse', goalTool, textBlock(finalToken)));
  else if (cached) feed(goalMessageEnd('toolUse', goalTool, later));
  else feed(goalMessageEnd('toolUse', goalTool, thinkingBlock('Verified pre-B thought'),
    ...(streamed ? [] : [textBlock(finalToken)]), pending, ...(streamed ? [textBlock(finalToken)] : [])));

  const closed = await live();
  const expected = [userRow, ...(unindexed || cached ? [{ kind: 'tool', id: first.id }] : []),
    ...(plain ? [] : [{ kind: 'tool', id: goalTool.id }]), ...(unindexed ? [] : [{ kind: 'assistant', text: finalToken, streaming: false }])];
  expect.soft(visible(closed), 'published presentation at message close').toMatchObject(expected);
  expect.soft(await appended()).toStrictEqual(closed);
  expect.soft(writes.mock.calls.map(([, item]) => item.id)).toEqual(closed.map(({ id }) => id));
  if (streamed) {
    const row = before.at(-1);
    expect.soft(row).toMatchObject({ kind: 'assistant', text: finalToken, streaming: true });
    expect.soft(closed.at(-1)?.id).toBe(row?.id);
    expect.soft(published.filter(({ id }) => id === row?.id)).toHaveLength(2);
  }

  feed(goalStart);
  feed(goalMessageEnd('stop', thinkingBlock('No eligible prose.')));
  feed({ type: 'agent_settled' });
  await settled();
  expect.soft(goal()?.goal, 'Goal only consumes eligible prose').toMatchObject({
    status: completes ? 'complete' : 'active', iterations: completes ? 0 : 1,
  });
  const terminal = await live();
  const conversation = terminal.filter(({ kind }) => kind !== 'info');
  expect.soft(conversation.slice(0, closed.length)).toStrictEqual(closed);
  expect.soft(visible(conversation.slice(closed.length))).toStrictEqual([assistant('', 'No eligible prose.'), { kind: 'turn' }]);
  const disk = [...conversation, ...terminal.filter(({ kind }) => kind === 'info')];
  expect.soft(await appended()).toStrictEqual(disk);
  expect.soft(writesAtTurn).toEqual([disk.map(({ id }) => id)]);
  expect.soft(terminal.at(-1)).toMatchObject({ kind: 'turn', status: 'completed' });
  await vi.advanceTimersByTimeAsync(6_500);
  if (goal()?.goal?.iterations) await expect.poll(() => prompts.length).toBe(2);
  expect.soft(prompts, 'actual outgoing Pi prompts').toEqual(completes ? ['go'] : ['go', expect.stringContaining('Goal check-in 1/3')]);
  expect(await restart()).toStrictEqual(await appended());
}));

it.each([false, true])('keeps verified Pi Goal prose after an unindexed close (omitted tool: %s)', (omitted) => goalReplay(async ({
  feed, settled, live, appended, restart, goal, prompts,
}) => {
  const first = { ...goalTool, id: 'first' };
  feed(goalStart);
  feed(indexedUpdate('toolcall_end', 2, { toolCall: first }));
  feed(compactUpdate({ type: 'toolcall_end', toolCall: goalTool }));
  if (omitted) feed(indexedUpdate('toolcall_start', 4, { id: 'omitted' }));
  // The last tool shifts left of the cursor in both cases. With an omission,
  // only the source-verified prefix before the earlier published tool is safe.
  feed(goalMessageEnd('toolUse', ...(omitted ? [textBlock(finalToken)] : []), first, goalTool,
    textBlock(omitted ? 'unverified tail' : finalToken)));
  const atClose = await live();
  const tools = [{ kind: 'tool', id: first.id }, { kind: 'tool', id: goalTool.id }];
  expect(visible(atClose)).toStrictEqual([userRow, ...tools, assistant(finalToken)]);
  expect(await appended()).toStrictEqual(atClose);
  feed(goalStart);
  feed(goalMessageEnd('stop', thinkingBlock('No later prose.')));
  feed({ type: 'agent_settled' });
  await settled();
  expect(goal()?.goal).toMatchObject({ status: 'complete', iterations: 0 });
  await vi.advanceTimersByTimeAsync(6_500);
  expect(prompts).toEqual(['go']);
  expect(await restart()).toStrictEqual(await appended());
}));

// Synthetic RPC defenses, not traces attributed to a live Pi producer.
it.each([
  { lane: 'Spec: thinking-only slice admits streamed failed-checks prose', speaking: false, mapped: true },
  { lane: 'Spec: speaking slice takes precedence over completed update prose', speaking: true, mapped: true },
  { lane: 'Spec: unmapped pending tool does not authorize streamed prose', speaking: false, mapped: false },
] as const)('Pi tail provenance $lane', ({ speaking, mapped }) => goalReplay(async ({
  feed, live, appended, restart, settled, goal, prompts, writesAtTurn, published,
}) => {
  const pending = { ...goalTool, id: 'pending' };
  const failed = 'Checks failed; work remains.';
  feed(goalStart);
  feed(indexedUpdate('text_delta', 0, { delta: finalToken }));
  feed(indexedUpdate('text_end', 0, { content: finalToken }));
  feed(indexedUpdate('thinking_end', 1, { content: 'before A' }));
  feed(indexedUpdate('toolcall_end', 2, { toolCall: goalTool }));
  feed(indexedUpdate('thinking_end', 3, { content: 'pre-B' }));
  if (!speaking) feed(indexedUpdate('text_delta', 4, { delta: failed }));
  feed(indexedUpdate('text_end', 4, { content: failed }));
  feed(indexedUpdate('toolcall_start', 5, { id: pending.id }));
  const priorRow = (await live()).at(-1);
  feed(goalMessageEnd('toolUse', textBlock(finalToken), goalTool, thinkingBlock('pre-B'),
    ...(speaking ? [textBlock(finalToken)] : []), mapped ? pending : { ...pending, id: 'unknown' }));
  const closed = await live();
  expect.soft(visible(closed), 'Spec live rows at message close').toStrictEqual([
    userRow, assistant(finalToken, 'before A'), { kind: 'tool', id: goalTool.id }, assistant(speaking ? finalToken : failed, mapped ? 'pre-B' : ''),
  ]);
  if (!speaking) {
    expect.soft(priorRow).toMatchObject({ kind: 'assistant', text: failed, streaming: true });
    expect.soft(closed.at(-1)?.id).toBe(priorRow?.id);
    expect.soft(published.filter(({ id }) => id === priorRow?.id)).toHaveLength(2);
  }
  expect.soft(await appended(), 'Spec appended rows at message close').toStrictEqual(closed);
  await checkTailProvenance({ feed, live, appended, restart, settled, goal, prompts, writesAtTurn }, closed, speaking || !mapped);
}));

it.each([
  { lane: 'Standards: mapped pending tool bounds held prose after unindexed close', indexed: false, mapped: true },
  { lane: 'Standards: indexed close preserves held prose', indexed: true, mapped: true },
  { lane: 'Standards: unmapped pending tool cannot release held prose', indexed: false, mapped: false },
] as const)('Pi tail provenance $lane', ({ indexed, mapped }) => goalReplay(async ({
  feed, live, appended, restart, settled, goal, prompts, writesAtTurn,
}) => {
  const second = { ...goalTool, id: 'second' };
  const pending = { ...goalTool, id: 'pending' };
  feed(goalStart);
  feed(indexedUpdate('toolcall_start', 0, { id: goalTool.id }));
  feed(indexedUpdate('toolcall_start', 2, { id: second.id }));
  feed(indexedUpdate('text_delta', 1, { delta: finalToken }));
  feed(indexedUpdate('text_end', 1, { content: finalToken }));
  feed(indexedUpdate('toolcall_end', 2, { toolCall: second }));
  feed(indexedUpdate('toolcall_start', 3, { id: pending.id }));
  feed(compactUpdate({ type: 'toolcall_end', toolCall: goalTool, ...(indexed ? { contentIndex: 0 } : {}) }));
  feed(goalMessageEnd('toolUse', goalTool, second, mapped ? pending : { ...pending, id: 'unknown' }));
  const closed = await live();
  expect.soft(visible(closed), 'Standards live rows at message close').toStrictEqual([
    userRow, { kind: 'tool', id: second.id }, { kind: 'tool', id: goalTool.id }, ...(mapped ? [assistant(finalToken)] : []),
  ]);
  expect.soft(await appended(), 'Standards appended rows at message close').toStrictEqual(closed);
  await checkTailProvenance({ feed, live, appended, restart, settled, goal, prompts, writesAtTurn }, closed, mapped);
}));

async function checkTailProvenance({ feed, live, appended, restart, settled, goal, prompts, writesAtTurn }: Pick<
  Parameters<Parameters<typeof replay>[0]>[0], 'feed' | 'live' | 'appended' | 'restart' | 'settled' | 'goal' | 'prompts' | 'writesAtTurn'
>, closed: TranscriptItem[], completes: boolean) {
  feed(goalStart);
  feed(goalMessageEnd('stop', thinkingBlock('No eligible prose.')));
  feed({ type: 'agent_settled' });
  await settled();
  expect.soft(goal()?.goal, 'Goal only consumes eligible prose').toMatchObject({ status: completes ? 'complete' : 'active', iterations: completes ? 0 : 1 });
  const terminal = await live();
  const conversation = terminal.filter(({ kind }) => kind !== 'info');
  expect.soft(conversation.slice(0, closed.length)).toStrictEqual(closed);
  expect.soft(visible(conversation.slice(closed.length))).toStrictEqual([assistant('', 'No eligible prose.'), { kind: 'turn' }]);
  const disk = [...conversation, ...terminal.filter(({ kind }) => kind === 'info')];
  expect.soft(await appended(), 'terminal appended rows').toStrictEqual(disk);
  expect.soft(writesAtTurn, 'exact append order and count at turn completion').toEqual([disk.map(({ id }) => id)]);
  await vi.advanceTimersByTimeAsync(6_500);
  if (goal()?.goal?.iterations) await expect.poll(() => prompts.length).toBe(2);
  expect.soft(prompts, 'actual outgoing Pi prompts').toEqual(completes ? ['go'] : ['go', expect.stringContaining('Goal check-in 1/3')]);
  expect(await restart(), 'strict reopen parity').toStrictEqual(await appended());
}

const goalThinkingOnly = (feed: (event: object) => void) => {
  feed(goalStart);
  feed(goalMessageEnd('stop', thinkingBlock('No prose on this turn.')));
  feed({ type: 'agent_settled' });
};

it.each(['completed', 'failed', 'interrupted'] as const)('does not carry Pi Goal prose from a turn that %s', (outcome) => goalReplay(async ({
  feed, settled, send, goal, replaceGoal, prompts, published,
}) => {
  feed(goalStart);
  const stopReason = outcome === 'failed' ? 'error' : outcome === 'interrupted' ? 'aborted' : 'stop';
  const finish = goalMessageEnd(stopReason, textBlock(finalToken));
  feed({ ...finish, message: { ...finish.message, errorMessage: outcome === 'failed' ? 'Fixture failure' : undefined } });
  feed({ type: 'agent_settled' });
  await settled();
  expect(published.filter((item) => item.kind === 'turn').map(({ status }) => status)).toEqual([outcome]);
  expect(goal()?.goal).toMatchObject({ status: outcome === 'completed' ? 'complete' : 'active', iterations: 0 });
  await vi.advanceTimersByTimeAsync(6_500);
  expect(prompts).toEqual(['go']);
  if (outcome === 'completed') await replaceGoal();
  else await send('next');
  expect(prompts.length).toBe(2);
  goalThinkingOnly(feed);
  await settled();
  expect(goal()?.goal).toMatchObject({ status: 'active', iterations: 1 });
  await vi.advanceTimersByTimeAsync(6_500);
  await expect.poll(() => prompts.length).toBe(3);
  expect(prompts[2]).toEqual(expect.stringContaining('Goal check-in 1/'));
}));

it('keeps a replacement Goal scoped to its own kickoff while Pi stats settle', () => {
  const stats = Promise.withResolvers<object>();
  return goalReplay(async ({ feed, settled, replaceGoal, goal, prompts }) => {
    goalWire('Earlier prose', finalToken).forEach(feed);
    feed({ type: 'agent_settled' });
    await replaceGoal();
    expect(prompts).toEqual(['go']);
    stats.resolve({});
    await settled();
    expect(goal()?.goal).toMatchObject({ objective: 'Replacement', status: 'active', iterations: 0 });
    await vi.advanceTimersByTimeAsync(6_500);
    await expect.poll(() => prompts.length).toBe(2);
    expect(prompts).toEqual(['go', expect.stringContaining('<goal>\nReplacement\n</goal>')]);
    expect(prompts[1]).toEqual(expect.stringContaining('You have a persistent goal'));
  }, { stats: stats.promise });
});

it.each(['stop', 'replacement'] as const)('does not deliver a Pi Goal completion after %s during stats', (mode) => {
  const stats = Promise.withResolvers<object>();
  return goalReplay(async ({ feed, settled, send, stop, goal, prompts, published, appended }) => {
    goalWire('Earlier prose', finalToken).forEach(feed);
    feed({ type: 'agent_settled' });
    const oldTurn = settled();
    await stop();
    if (mode === 'replacement') await send('replacement input');
    stats.resolve({ sessionFile: 'obsolete.jsonl', cost: 1.25 });
    await oldTurn;
    await vi.advanceTimersByTimeAsync(6_500);
    expect(goal()?.harnessRef.piSessionFile).toBeUndefined();
    expect(goal()?.usage.costUsd).toBe(0);
    expect(goal()?.goal).toMatchObject({ status: 'active', iterations: 0 });
    expect(published.filter((item) => item.kind === 'turn')).toEqual([]);
    expect((await appended()).filter((item) => item.kind === 'turn')).toEqual([]);
    expect(prompts).toEqual(mode === 'replacement' ? ['go', 'replacement input'] : ['go']);
  }, { stats: stats.promise });
});
