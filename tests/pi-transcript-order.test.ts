import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { AnalyticsStore } from '../src/main/analytics';
import { PiAdapter } from '../src/main/harness/pi';
import { createAdapter } from '../src/main/harness/registry';
import { emptyUsage } from '../src/main/models/static-models';
import { SessionManager } from '../src/main/session-manager';
import { defaultSettings, type SettingsStore } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import type { SessionEventEnvelope, TranscriptItem } from '../src/shared/types';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

it('reopens real Pi tool and assistant rows in first-publication order', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-pi-order-'));
  const store = new SessionStore(root);
  const published = new Map<string, TranscriptItem>();
  const pushEvent = ({ event }: SessionEventEnvelope) => {
    if (event.type === 'item.upsert') published.set(event.item.id, structuredClone(event.item));
  };
  let adapter!: PiAdapter;
  let prompts = 0;
  vi.mocked(createAdapter).mockImplementation((_harness, ctx) => {
    adapter = new PiAdapter(ctx);
    const rpc = adapter as unknown as { child: unknown; extensionCapabilities: Set<string>; request(type: string): Promise<unknown> };
    vi.spyOn(adapter, 'start').mockImplementation(async () => {
      rpc.child = {};
      rpc.extensionCapabilities = new Set(['tools', 'approvals', 'subagents']);
      rpc.request = async (type) => {
        if (type === 'prompt') prompts++;
        return {};
      };
    });
    const dispose = adapter.dispose.bind(adapter);
    vi.spyOn(adapter, 'dispose').mockImplementation(async () => { rpc.child = null; await dispose(); });
    return adapter;
  });
  const managerFor = (store: SessionStore) => new SessionManager({
    store, settings: { get: () => defaultSettings() } as SettingsStore,
    runtime: {} as ConstructorParameters<typeof SessionManager>[0]['runtime'],
    analytics: { recordUserMessage: vi.fn(), touchSession: vi.fn(), recordTurn: vi.fn(), recordUsage: vi.fn(), recordToolCall: vi.fn() } as unknown as AnalyticsStore,
    getSecret: async () => undefined, pushEvent, pushSessions: vi.fn(), notify: vi.fn(), log: vi.fn(),
  });
  const manager = managerFor(store);
  const id = 'pi-order';
  const feed = (event: Record<string, unknown>) => (adapter as unknown as { handleLine(line: string): void }).handleLine(JSON.stringify(event));
  const startAssistant = () => feed({ type: 'message_start', message: { role: 'assistant', content: [] } });
  const finish = (stopReason: string, content: object[] = []) => {
    feed({ type: 'message_end', message: { role: 'assistant', stopReason, content, errorMessage: stopReason === 'error' ? 'scripted error' : undefined } });
  };
  const settle = async (count: number) => {
    feed({ type: 'agent_end' });
    feed({ type: 'agent_settled' });
    await vi.waitFor(() => expect([...published.values()].filter(item => item.kind === 'turn')).toHaveLength(count));
  };
  try {
    await store.load();
    await store.upsert({ id, title: 'Pi order', createdAt: 1, updatedAt: 1, cwd: root, status: 'idle', harnessRef: {},
      config: { harness: 'pi', permissionMode: 'ask', projectRoot: root }, usage: emptyUsage() });
    await manager.send(id, { text: 'first' });
    feed({ type: 'agent_start' });
    for (const [index, text, thinking] of [[0, '', ''], [1, 'Real commentary.', ''], [2, '', 'Private reasoning.']] as const) {
      startAssistant();
      if (text || thinking) feed({ type: 'message_update', assistantMessageEvent: { type: text ? 'text_delta' : 'thinking_delta', delta: text || thinking } });
      const tool = { type: 'tool_execution_start', toolCallId: `call-${index}`, toolName: 'read', args: { path: 'fixture.txt' } };
      feed(tool);
      feed(tool);
      finish('toolUse');
      feed({ type: 'tool_execution_end', toolCallId: tool.toolCallId, toolName: tool.toolName, isError: false, result: { content: [{ type: 'text', text: 'fixture' }] } });
    }
    startAssistant();
    finish('stop', [{ type: 'text', text: 'done' }]);
    await settle(1);
    for (const [index, reason] of [[2, 'error'], [3, 'aborted'], [4, 'stop']] as const) {
      await manager.send(id, { text: `prompt-${index}` });
      feed({ type: 'agent_start' });
      startAssistant();
      finish(reason, [{ type: 'text', text: reason }]);
      await settle(index);
    }
    expect(prompts).toBe(4);
    const settled = await manager.transcriptSnapshot(id);
    const expected = [...published.values()];
    expect(expected.slice(0, 8).map(item => item.kind)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
    expect(expected.filter(item => item.kind === 'assistant').map(item => [item.text, item.thinking, item.streaming])).toEqual([
      ['', '', false], ['Real commentary.', '', false], ['', 'Private reasoning.', false], ['done', '', false], ['error', '', false], ['aborted', '', false], ['stop', '', false],
    ]);
    expect(expected.filter(item => item.kind === 'tool').map(item => [item.id, item.status])).toEqual([['call-0', 'done'], ['call-1', 'done'], ['call-2', 'done']]);
    expect(expected.filter(item => item.kind === 'turn').map(item => item.status)).toEqual(['completed', 'failed', 'interrupted', 'completed']);
    expect(settled.items).toEqual(expected);
    const rows = (await fs.readFile(path.join(store.sessionDir(id), 'transcript.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as TranscriptItem);
    expect([...new Set(rows.map(item => item.id))], 'raw JSONL first occurrences').toEqual([...published.keys()]);
    expect(await store.readTranscript(id)).toEqual(expected);
    const reopened = new SessionStore(root);
    await reopened.load();
    expect(await reopened.readTranscript(id)).toEqual(expected);
    expect((await managerFor(reopened).transcriptSnapshot(id)).items).toEqual(expected);
  } finally {
    await manager.stopAll();
    await manager.flushPendingPersists();
    await store.readTranscript(id);
    await fs.rm(root, { recursive: true, force: true });
  }
});
