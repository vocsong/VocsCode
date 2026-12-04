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
  writes: { mock: { calls: Parameters<SessionStore['appendTranscript']>[] } };
}) => Promise<void>) {
  const id = 'pi-replay';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-pi-transcript-'));
  const store = new SessionStore(root);
  const writes = vi.spyOn(store, 'appendTranscript');
  const first = new Set<string>();
  let adapter: PiAdapter | undefined;
  vi.mocked(createAdapter).mockImplementation((_harness, ctx) => {
    adapter = new PiAdapter(ctx);
    // Only the subprocess boundary is stubbed: feed the same JSON lines as CLI/SDK RPC.
    vi.spyOn(adapter, 'start').mockResolvedValue();
    vi.spyOn(adapter, 'send').mockResolvedValue();
    return adapter;
  });
  const makeManager = (disk: SessionStore) => new SessionManager({
    store: disk, settings: { get: () => defaultSettings() } as SettingsStore,
    runtime: undefined as unknown as RuntimeResolver,
    analytics: { recordUserMessage: vi.fn(), touchSession: vi.fn(), recordToolCall: vi.fn() } as unknown as AnalyticsStore,
    getSecret: async () => undefined,
    pushEvent: ({ event }) => { if (event.type === 'item.upsert') first.add(event.item.id); },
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
      writes,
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
