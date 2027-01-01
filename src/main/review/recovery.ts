/**
 * What the app closed on, and what may become of it: read from what is saved, before anything is planned. This only
 * decides. `ReviewService` starts, sends and saves.
 */
import { z } from 'zod';
import { usageLimitOf, type UsageLimit } from '../../shared/usage-limit';
import type { HandedOver, ReviewAttempt, ReviewOperation, ReviewState } from '../../shared/review';
import type { SessionMeta, TranscriptItem } from '../../shared/types';
import { packetMark } from './repair';

/** How many reviews of one job are started again by themselves because the app closed during them. */
const MOST_REPLACED = 2;

/**
 * Where a review was when the app closed. `waits`: nothing of it had begun. `limited`: a usage limit cut it off, so its
 * session goes on. `answered`: it had said all it was asked for. `cut`: nobody knows how far it was.
 */
export type Left = { as: 'waits' } | { as: 'limited'; limit?: UsageLimit; at?: number } | { as: 'answered' } | { as: 'cut' };

/** `items`: the transcript of its session. */
export function leftAs(attempt: Pick<ReviewAttempt, 'limited' | 'sessionId'> & { status: string }, meta: SessionMeta | undefined, items: readonly TranscriptItem[]): Left {
  if (attempt.status === 'queued' && !attempt.limited) return { as: 'waits' };
  if (!attempt.sessionId || !meta || meta.archived) return { as: 'cut' };
  if (attempt.limited) return { as: 'limited' };
  const asked = items.findLastIndex(({ kind }) => kind === 'user');
  if (asked < 0) return { as: 'cut' };
  // What the harness says after a turn, such as what it cost, is no new one.
  const after = items.slice(asked + 1);
  const turn = after.findLast(({ kind }) => kind === 'turn');
  if (turn?.kind !== 'turn' || after.slice(after.indexOf(turn) + 1).some(({ kind }) => kind === 'assistant' || kind === 'tool')) return { as: 'cut' };
  if (turn.status === 'completed') return { as: 'answered' };
  const limit = usageLimitOf(turn);
  return limit ? { as: 'limited', limit, at: turn.ts } : { as: 'cut' };
}

/** Why a review that was cut off is not started again by itself, as far as the saved reviews tell. */
export function notReplaced({ attempts }: Pick<ReviewState, 'attempts'>, attempt: ReviewAttempt): string | undefined {
  if (attempt.replaces) return 'It had been started again by itself once already.';
  return attempts.filter(({ scopeId, replaces }) => scopeId === attempt.scopeId && replaces).length >= MOST_REPLACED ? `${MOST_REPLACED} reviews of this job have been started again by themselves already.` : undefined;
}

/**
 * Whether the builder got these findings. Only its transcript can show that it did. That they are not there proves
 * nothing: the app can have closed after they went out and before that was written down.
 */
export const hasPacket = (items: readonly TranscriptItem[], packet: Pick<ReviewOperation, 'id'>): boolean => items.some((item) => item.kind === 'user' && item.text.includes(packetMark(packet.id)));

const handedOver = z.object({ v: z.literal(1), jobId: z.string().min(1), head: z.string().min(1), at: z.number().int().nonnegative(), over: z.boolean().optional(), note: z.string().optional() });

/** What was handed over before the app closed. What can't be read is as good as never handed over, so nothing starts because of it. */
export function readHanded({ handed, scopes, candidates }: Pick<ReviewState, 'handed' | 'scopes' | 'candidates'>): HandedOver[] {
  if (!Array.isArray(handed)) return [];
  return handed.flatMap((raw: unknown) => {
    const read = handedOver.safeParse(raw);
    if (!read.success) return [];
    const { over, note, ...entry } = read.data;
    // Its review was saved, and then the app closed.
    const taken = candidates.some(({ scopeId, head }) => head === entry.head && scopes.some(({ id, jobId }) => id === scopeId && jobId === entry.jobId));
    return [{ ...entry, ...(over || taken ? { over: true } : {}), ...(note ? { note } : {}) }];
  });
}
