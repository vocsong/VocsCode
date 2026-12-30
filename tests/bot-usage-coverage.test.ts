import { expect, it, vi } from 'vitest';
import { AcpAdapter } from '../src/main/harness/acp';
import { ClaudeUsageTracker } from '../src/main/harness/claude-usage';
import { PiUsageAndFastMode } from '../src/main/harness/pi-usage';
import type { SessionMeta, TranscriptItem } from '../src/shared/types';
import { makeTestHarnessContext } from './support/harness-context';

const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 };
const missing = { tokens: false, cost: false };

it('Pi distinguishes raw zero samples from padded stream fields and context-only stats', () => {
  const pi = new PiUsageAndFastMode(usage, { emit: vi.fn(), info: vi.fn(), updateMeta: vi.fn() });
  pi.beginTurn();
  pi.onAssistantEnd({ output: 0 });
  expect(pi.finishTurn(undefined).coverage).toEqual({ tokens: true, cost: false });
  pi.beginTurn();
  pi.onAssistantEnd({ cost: { total: 1 } });
  expect(pi.finishTurn(undefined)).toMatchObject({ turnCost: 1, coverage: { tokens: false, cost: true } });
  pi.beginTurn();
  pi.applySessionStats({ contextUsage: { tokens: 12 } });
  expect(pi.finishTurn(undefined).coverage).toEqual(missing);
  pi.beginTurn();
  pi.applySessionStats({ tokens: { input: 0 }, cost: 0 });
  expect(pi.finishTurn(undefined).coverage).toEqual({ tokens: true, cost: true });
});

it('Claude keeps streamed evidence on interruption and resets it before a cost-only result', () => {
  const claude = new ClaudeUsageTracker(usage, { emit: vi.fn(), providers: () => [], activeModel: () => undefined, providerId: () => undefined });
  claude.beginTurn();
  claude.reportStreamUsage({ type: 'message_delta', usage: { output_tokens: 0 } });
  expect(claude.settleInterrupted().coverage).toEqual({ tokens: true, cost: false });
  claude.beginTurn();
  expect(claude.settleResult({ total_cost_usd: 0 }).coverage).toEqual({ tokens: false, cost: true });
  claude.beginTurn();
  expect(claude.settleResult({}).coverage).toEqual(missing);
});

it('Antigravity separates context, prompt tokens and cumulative cost without a priced model', async () => {
  const turns: Extract<TranscriptItem, { kind: 'turn' }>[] = [];
  const adapter = new AcpAdapter(makeTestHarnessContext({
    session: () => ({ usage }) as SessionMeta,
    emit: (event) => { if (event.type === 'item.upsert' && event.item.kind === 'turn') turns.push(event.item); }
  }), 'antigravity');
  const mock = adapter as unknown as { sessionId: string; conn: { prompt(): Promise<object> }; onSessionUpdate(params: object): void };
  mock.sessionId = 'fixture';
  let sample: object | undefined;
  let cost: object | undefined = undefined;
  mock.conn = { prompt: async () => {
    mock.onSessionUpdate({ sessionId: 'fixture', update: { sessionUpdate: 'usage_update', used: 42, cost } });
    return { stopReason: 'end_turn', usage: sample };
  } };
  await adapter.send({ text: 'context' });
  sample = { inputTokens: 0 };
  await adapter.send({ text: 'tokens' });
  sample = undefined;
  cost = { amount: 0 };
  await adapter.send({ text: 'cost' });
  expect(turns.map((turn) => turn.coverage)).toEqual([missing, { tokens: true, cost: false }, { tokens: false, cost: true }]);
});
