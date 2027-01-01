/** The exact order of events Claude and Pi emit for a scripted native stream. A final transcript
 *  hides a changed row id, a repeated delta or a row that settles on the wrong side of a tool card. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClaudeAdapter } from '../src/main/harness/claude';
import { PiAdapter } from '../src/main/harness/pi';
import type { HarnessContext } from '../src/main/harness/types';
import type { SessionEvent, SessionMeta } from '../src/shared/types';
import { emptyUsage } from '../src/main/models/static-models';
import { eventSequence } from './support/event-sequence';
import { makeTestHarnessContext } from './support/harness-context';

beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: 0 }));
afterEach(() => void vi.useRealTimers());

function stubCtx(harness: 'claude' | 'pi'): { ctx: HarnessContext; events: SessionEvent[] } {
  const events: SessionEvent[] = [];
  const meta: SessionMeta = {
    id: 's1', title: 't', createdAt: 0, updatedAt: 0, cwd: '.', status: 'idle', harnessRef: {}, usage: emptyUsage(),
    config: { harness, projectRoot: '.', permissionMode: 'ask' }
  };
  const ctx = makeTestHarnessContext({
    sessionId: 's1',
    session: () => meta,
    settings: () => ({ claude: { settingSources: [], useProviderKey: false }, pi: { extraArgs: [] } }) as never,
    runtime: {},
    sessionDir: '',
    permissionMode: () => 'ask' as const,
    effort: () => undefined,
    getApiKey: async () => undefined,
    emit: (event: SessionEvent) => events.push(structuredClone(event)),
    requestApproval: async () => ({ optionId: 'deny' }) as never,
    updateRef: () => {},
    updateMeta: () => {},
    log: () => {},
    readJson: async () => null,
    writeJson: async () => {}
  });
  return { ctx, events };
}

type Native = Record<string, unknown>;

/** Feeds each message one millisecond after the last, so a row's `ts` names the message that set it. */
function play(messages: Native[], handle: (message: Native) => void): void {
  for (const message of messages) {
    vi.setSystemTime(Date.now() + 1);
    handle(message);
  }
}

function playClaude(messages: Native[]): unknown[] {
  const { ctx, events } = stubCtx('claude');
  const adapter = new ClaudeAdapter(ctx) as unknown as { handle: (message: unknown, query: unknown) => void };
  play(messages, (message) => adapter.handle(message, null));
  return eventSequence(events);
}

async function playPi(messages: Native[]): Promise<unknown[]> {
  const { ctx, events } = stubCtx('pi');
  const adapter = new PiAdapter(ctx) as unknown as { handleLine: (line: string) => void };
  play(messages, (message) => adapter.handleLine(JSON.stringify(message)));
  // The end of a turn waits for a stats request, which fails here because no Pi is running.
  await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: 'item.upsert', item: { kind: 'turn' } }));
  return eventSequence(events);
}

const claudeDelta = (delta: Native): Native => ({ type: 'stream_event', event: { type: 'content_block_delta', delta } });
const claudeMessage = (...content: Native[]): Native => ({ type: 'assistant', message: { role: 'assistant', model: 'claude-x', content } });
const claudeResult: Native = { type: 'result', subtype: 'success', duration_ms: 1 };

it('Claude: keeps the longer of stream and snapshot, and settles a row below the tool call that ends it', () => {
  expect(playClaude([
    claudeDelta({ type: 'thinking_delta', thinking: 'Let me' }),
    claudeDelta({ type: 'text_delta', text: 'Reading' }),
    claudeMessage({ type: 'thinking', thinking: 'Let me look' }),
    claudeMessage({ type: 'text', text: 'Reading.' }),
    claudeMessage({ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.txt' } }),
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a' }] } },
    claudeDelta({ type: 'text_delta', text: 'Done' }),
    claudeMessage({ type: 'text', text: 'Do' }),
    claudeResult
  ])).toEqual([
    'status running',
    { id: 'a1', kind: 'assistant', ts: 1, text: '', streaming: true },
    { type: 'item.delta', id: 'a1', thinkingDelta: 'Let me' },
    { type: 'item.delta', id: 'a1', textDelta: 'Reading' },
    { id: 'a1', kind: 'assistant', ts: 4, text: 'Reading.', thinking: 'Let me look', model: 'claude-x', streaming: true },
    'tool t1 running',
    { id: 'a1', kind: 'assistant', ts: 5, text: 'Reading.', thinking: 'Let me look', model: 'claude-x', streaming: false },
    'tool t1 done',
    { id: 'a2', kind: 'assistant', ts: 7, text: '', streaming: true },
    { type: 'item.delta', id: 'a2', textDelta: 'Done' },
    { id: 'a2', kind: 'assistant', ts: 8, text: 'Done', model: 'claude-x', streaming: true },
    { id: 'a2', kind: 'assistant', ts: 9, text: 'Done', model: 'claude-x', streaming: false },
    'turn completed',
    'status idle'
  ]);
});

it('Claude: opens no row for a message that is only a tool call', () => {
  expect(playClaude([
    claudeDelta({ type: 'signature_delta', signature: 'sig' }),
    claudeMessage({ type: 'thinking', thinking: '' }),
    claudeMessage({ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.txt' } }),
    claudeResult
  ])).toEqual(['status running', 'tool t1 running', 'turn completed', 'status idle']);
});

const piUpdate = (assistantMessageEvent: Native): Native => ({ type: 'message_update', assistantMessageEvent });
const piCall = (id: string): Native => piUpdate({ type: 'toolcall_end', toolCall: { id, name: 'bash', arguments: { command: id } } });
const piEnd = (model: string, ...content: Native[]): Native => ({ type: 'message_end', message: { role: 'assistant', model, content } });
const piStart: Native = { type: 'message_start', message: { role: 'assistant', model: 'm1' } };

it('Pi: does not repeat text after several tool calls, and takes the final message as the text of an open row', async () => {
  expect(await playPi([
    piStart,
    piUpdate({ type: 'thinking_delta', delta: 'Two files' }),
    piUpdate({ type: 'text_delta', delta: 'Checking both.' }),
    piCall('t1'),
    piCall('t2'),
    piEnd('m1', { type: 'thinking', thinking: 'Two files' }, { type: 'text', text: 'Checking both.' }),
    piStart,
    piUpdate({ type: 'text_delta', delta: 'Don' }),
    piEnd('m2', { type: 'text', text: 'Done' }),
    { type: 'agent_settled' }
  ])).toEqual([
    { id: 'a1', kind: 'assistant', ts: 1, text: '', thinking: '', model: 'm1', streaming: true },
    { type: 'item.delta', id: 'a1', thinkingDelta: 'Two files' },
    { type: 'item.delta', id: 'a1', textDelta: 'Checking both.' },
    'tool t1 running',
    { id: 'a1', kind: 'assistant', ts: 1, text: 'Checking both.', thinking: 'Two files', model: 'm1', streaming: false },
    'tool t2 running',
    { id: 'a2', kind: 'assistant', ts: 7, text: '', thinking: '', model: 'm1', streaming: true },
    { type: 'item.delta', id: 'a2', textDelta: 'Don' },
    { id: 'a2', kind: 'assistant', ts: 7, text: 'Done', thinking: '', model: 'm2', streaming: false },
    'turn completed'
  ]);
});

it('Pi: keeps a row without text open across a tool call, and settles an unfinished one with the turn', async () => {
  expect(await playPi([
    piStart,
    piUpdate({ type: 'thinking_delta', delta: 'Hm' }),
    piCall('t1'),
    piUpdate({ type: 'text_delta', delta: 'One' }),
    piCall('t2'),
    piUpdate({ type: 'text_delta', delta: 'Two' }),
    { type: 'agent_settled' }
  ])).toEqual([
    { id: 'a1', kind: 'assistant', ts: 1, text: '', thinking: '', model: 'm1', streaming: true },
    { type: 'item.delta', id: 'a1', thinkingDelta: 'Hm' },
    'tool t1 running',
    { type: 'item.delta', id: 'a1', textDelta: 'One' },
    'tool t2 running',
    { id: 'a1', kind: 'assistant', ts: 1, text: 'One', thinking: 'Hm', model: 'm1', streaming: false },
    { id: 'a2', kind: 'assistant', ts: 6, text: '', thinking: '', streaming: true },
    { type: 'item.delta', id: 'a2', textDelta: 'Two' },
    { id: 'a2', kind: 'assistant', ts: 6, text: 'Two', thinking: '', streaming: false },
    'turn completed'
  ]);
});
