import type { TurnRecord } from '../shared/analytics/records';
import type { BotUsageRow } from '../shared/analytics/summary';
import { dayKey } from '../shared/analytics/usage-summary';
import type { SessionMeta, SubagentCompletion, TranscriptItem, UsageTotals } from '../shared/types';
import { totalTokens } from '../shared/usage-rollup';

type Turn = Extract<TranscriptItem, { kind: 'turn' }>;
type Amounts = Pick<BotUsageRow, 'tokens' | 'costUsd' | 'turns'>;
type Sample = Omit<Amounts, 'turns'> & { key: string; status: Turn['status'] };
interface SessionActivity {
  buckets: Record<string, BotUsageRow>;
  terminals: Record<string, Sample>;
  background: Record<string, true>;
}
export type BotActivity = Record<string, SessionActivity>;

function session(data: BotActivity, id: string): SessionActivity {
  return data[JSON.stringify(id)] ??= { buckets: {}, terminals: {}, background: {} };
}

function bucket(s: SessionActivity, meta: SessionMeta, day: string, override?: string, background = false, runtime?: string) {
  if (!meta.bot) throw new Error('Missing bot attribution');
  const { botId, role } = meta.bot;
  const harness = day ? runtime ?? meta.config.harness : 'Unknown';
  const active = meta.activeModel;
  const model = override ?? (day && active?.model ? [active.provider, active.model].filter(Boolean).join('/') : 'Unknown');
  const key = JSON.stringify([day, harness, model, background]);
  const row = s.buckets[key] ??= {
    botId, role, day, harness, model, turns: 0, tokens: null, costUsd: null,
    completed: 0, failed: 0, interrupted: 0, partial: !day || background
  };
  return { key, row };
}

function measured(u?: Partial<UsageTotals>): number | null {
  if (!u || ![u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens].some(Number.isFinite)) return null;
  return totalTokens({ inputTokens: u.inputTokens ?? 0, outputTokens: u.outputTokens ?? 0, cacheReadTokens: u.cacheReadTokens ?? 0, cacheWriteTokens: u.cacheWriteTokens ?? 0 });
}

function add(row: Amounts, delta: Amounts): void {
  row.turns += delta.turns;
  if (delta.tokens !== null) row.tokens = (row.tokens ?? 0) + delta.tokens;
  if (delta.costUsd !== null) row.costUsd = (row.costUsd ?? 0) + delta.costUsd;
}

/** Positive deltas follow the ordinary day ledger. Zero deltas alone prove nothing. */
export function attributeBotUsage(data: BotActivity, meta: SessionMeta, delta: UsageTotals, day: string): void {
  if (!meta.bot) return;
  const s = session(data, meta.id);
  let tokens = totalTokens(delta);
  let { costUsd, turns } = delta;
  if (!day) {
    for (const row of Object.values(s.buckets)) {
      tokens = Math.max(0, tokens - (row.tokens ?? 0));
      costUsd = Math.max(0, costUsd - (row.costUsd ?? 0));
      turns = Math.max(0, turns - row.turns);
    }
  }
  if (!tokens && !costUsd && !turns) return;
  add(bucket(s, meta, day).row, { tokens: tokens || null, costUsd: costUsd || null, turns });
}

/** Match only live, identified records from before this upgrade. Backfilled records can carry
 * the session's last model. Their amounts stay undated rather than guessing a runtime. */
export function recoverBotTurns(data: BotActivity, existing: readonly SessionMeta[], turns: readonly (TurnRecord & { turnItemId?: string })[]): void {
  const tagged = new Map(existing.filter((m) => m.bot && !data[JSON.stringify(m.id)]).map((m) => [m.id, m]));
  if (!tagged.size) return;
  for (const t of turns) {
    const meta = tagged.get(t.sessionId);
    if (!meta || t.ingest !== 'live' || !t.turnItemId || !t.endTs || t.status === 'open') continue;
    const s = session(data, meta.id);
    const id = JSON.stringify(t.turnItemId);
    if (s.terminals[id]) continue;
    const { key, row } = bucket(s, meta, dayKey(t.endTs), t.model || 'Unknown', false, t.harness);
    const tokens = measured(t.usage) || null;
    const costUsd = t.usage?.costUsd || null;
    s.terminals[id] = { key, status: t.status, tokens, costUsd };
    add(row, { turns: 1, tokens, costUsd });
  }
}

/** Background usage is exclusive of parent counters. Foreground cost is moved, never added. */
export function attributeBackground(data: BotActivity, meta: SessionMeta, completion: SubagentCompletion, day: string): boolean {
  const usage = completion.usage;
  if (!meta.bot || !usage) return true;
  const s = session(data, meta.id);
  const key = JSON.stringify(completion.agentId);
  if (s.background[key]) return false;
  s.background[key] = true;
  const model = completion.model ? `${completion.model.provider}/${completion.model.model}` : 'Unknown';
  add(bucket(s, meta, day, model, true).row, { tokens: measured(usage), costUsd: usage.costUsd ?? null, turns: usage.turns ?? 0 });
  return true;
}

export function moveBotCost(data: BotActivity, meta: SessionMeta, day: string, model: string, amount: number): void {
  const s = session(data, meta.id);
  const from = bucket(s, meta, day).row;
  if (!from.costUsd) return;
  const moved = Math.min(from.costUsd, amount);
  from.costUsd -= moved;
  const to = bucket(s, meta, day, model).row;
  to.costUsd = (to.costUsd ?? 0) + moved;
}

/** Keep only numeric evidence and stable IDs. A richer replay fills gaps without another outcome. */
export function attributeBotTurn(data: BotActivity, meta: SessionMeta, turn: Turn, day: string): void {
  if (!meta.bot || turn.carried) return;
  const s = session(data, meta.id);
  const id = JSON.stringify(turn.id);
  const old = s.terminals[id];
  const key = old?.key ?? bucket(s, meta, day).key;
  const tokens = turn.coverage?.tokens === false ? null : measured(turn.usage) ?? (turn.coverage?.tokens ? 0 : null);
  const costUsd = turn.coverage?.cost === false ? null : turn.costUsd ?? turn.usage?.costUsd ?? null;
  s.terminals[id] = { key, status: turn.status, tokens: tokens ?? old?.tokens ?? null, costUsd: costUsd ?? old?.costUsd ?? null };
}

/** A usage flush and its terminal can straddle midnight or model discovery. Reconcile before
 * filtering, across the session, so a terminal is never added to an already inclusive counter. */
function reconcile(s: SessionActivity): BotUsageRow[] {
  const rows = new Map<string, BotUsageRow>();
  const remaining: Amounts = { turns: 0, tokens: 0, costUsd: 0 };
  for (const [key, row] of Object.entries(s.buckets)) {
    rows.set(key, { ...row });
    if (!row.partial) add(remaining, row);
  }
  const samples = Object.values(s.terminals);
  for (const sample of samples) {
    const row = rows.get(sample.key);
    if (!row) continue;
    row[sample.status]++;
    row.partial ||= sample.tokens === null || sample.costUsd === null;
    for (const field of ['tokens', 'costUsd'] as const) {
      const value = sample[field];
      if (value === null) continue;
      const available = remaining[field] ?? 0;
      remaining[field] = Math.max(0, available - value);
      if (value > available || !value) row[field] = (row[field] ?? 0) + Math.max(0, value - available);
    }
  }
  // Prefer outcomes for placement. Leave only unmatched counter increments on their original day.
  let unmatched = Math.max(0, remaining.turns - samples.length);
  for (const row of rows.values()) {
    if (!row.day) continue;
    const outcomes = row.completed + row.failed + row.interrupted;
    if (!outcomes && row.partial) continue; // independent background work
    const extra = Math.min(unmatched, Math.max(0, row.turns - outcomes));
    unmatched -= extra;
    row.turns = outcomes + extra;
    row.partial ||= extra > 0 || !outcomes || row.tokens === null || row.costUsd === null;
  }
  return [...rows.values()].filter((r) => r.turns || r.tokens !== null || r.costUsd !== null);
}

export function botReport(data: BotActivity | undefined, days: number, now: number): BotUsageRow[] {
  const start = days ? dayKey(now - (days - 1) * 86400000) : '';
  const end = dayKey(now);
  const groups = new Map<string, BotUsageRow>();
  for (const s of Object.values(data ?? {})) {
    for (const row of reconcile(s)) {
      if (row.day < start || row.day > end) continue;
      const key = JSON.stringify([row.botId, row.role, row.day, row.model, row.harness]);
      const group = groups.get(key);
      if (!group) groups.set(key, row);
      else {
        add(group, row);
        group.partial ||= row.partial;
        for (const field of ['completed', 'failed', 'interrupted'] as const) group[field] += row[field];
      }
    }
  }
  return [...groups.values()].sort((a, b) => b.day.localeCompare(a.day));
}
