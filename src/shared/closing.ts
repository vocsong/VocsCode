/** What the warning before closing says, wherever it is shown. Keep this file free of Node/Electron/DOM imports. */
import { isServer, LEFT_RUNNING_MS } from './bots';
import type { OngoingItem } from './ongoing';

/** `endless`: all it has left is something that may never end by itself, such as a dev server. */
export type CloseWorkState = 'working' | 'needs-you' | 'endless';

/** One thing that closing would stop. A job counts once, however many sessions it has. */
export interface CloseWork {
  id: string;
  kind: 'job' | 'bot' | 'session';
  title: string;
  state: CloseWorkState;
}

export type CloseChoice = 'keep' | 'wait' | 'close';

export interface CloseState {
  /** Rises with every question, so an answer to an earlier one changes nothing. */
  id: number;
  phase: 'asking' | 'waiting';
  /** Asked again, because what is left will not end without the user. */
  again?: boolean;
  work: CloseWork[];
}

const NAMED = 3;

const sentence = (parts: readonly string[]): string => parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
/** Those of `some` that are named anywhere at all, and how many others there are. */
const quoted = (some: readonly CloseWork[], work = some): string => {
  const named = some.filter((entry) => work.slice(0, NAMED).includes(entry));
  const more = some.length - named.length;
  return sentence([...named.map(({ title }) => `“${title}”`), ...(more ? [named.length ? `${more} more` : `${more} ${more === 1 ? 'other' : 'others'}`] : [])]);
};

export const mayNeverEnd = (item: OngoingItem, now = Date.now()): boolean =>
  isServer(item, now) || item.detail === 'terminal' && now - item.startedAt > LEFT_RUNNING_MS || item.detail === 'schedule' || item.detail === 'cron' || item.kind === 'builder' && item.detail === 'stalled';

/** "2 jobs and 1 session" */
export function closeCount(work: readonly CloseWork[]): string {
  return sentence((['job', 'bot', 'session'] as const).flatMap((kind) => {
    const count = work.filter((entry) => entry.kind === kind).length;
    return count ? [`${count} ${kind}${count === 1 ? '' : 's'}`] : [];
  }));
}

export function closeNames(work: readonly CloseWork[]): { names: string[]; more: number } {
  return { names: work.slice(0, NAMED).map((entry) => entry.title), more: Math.max(0, work.length - NAMED) };
}

/** One line each. */
export function closeList(work: readonly CloseWork[]): string[] {
  const { names, more } = closeNames(work);
  return [...names, ...(more ? [`and ${more} more`] : [])];
}

export function closeQuestion(work: readonly CloseWork[]): string {
  if (!work.length) return 'Everything is done now, so nothing stops when you close.';
  const [are, they, stop] = work.length === 1 ? ['is', 'it', 'stops'] : ['are', 'they', 'stop'];
  return `${closeCount(work)} ${are} still working. If you close now, ${they} ${stop} and can continue next time.`;
}

/** What will not finish by itself, one sentence for each reason. */
export function closeHeldUp(work: readonly CloseWork[]): string[] {
  const asks = work.filter((entry) => entry.state === 'needs-you');
  const endless = work.filter((entry) => entry.state === 'endless');
  return [
    ...(asks.length ? [`${quoted(asks, work)} ${asks.length === 1 ? 'needs your answer before it' : 'need your answer before they'} can finish.`] : []),
    ...(endless.length ? [`${quoted(endless, work)} ${endless.length === 1 ? 'has' : 'have'} something running in the background that may never end by itself.`] : [])
  ];
}

export function closeWaiting(work: readonly CloseWork[]): string {
  if (!work.length) return 'Everything is done. Vocs Code closes in a moment.';
  return `Vocs Code closes when ${closeCount(work)} ${work.length === 1 ? 'is' : 'are'} done: ${quoted(work)}.`;
}

export const closeWhenDone = (work: readonly CloseWork[]): string => work.length === 1 ? 'Close when it is done' : 'Close when they are done';
