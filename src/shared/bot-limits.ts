/** A usage limit that keeps bots and jobs waiting, and how the user is told. */
import { clockTime } from './usage-limit';

/** Saved for each account that is out of usage, or for one model on it. */
export interface BotPause {
  /** Harness and provider, such as `claude:anthropic`: everything on it shares the limit. */
  account: string;
  /** Only models with this in their id wait. */
  model?: string;
  /** When it was first and last refused. */
  since: number;
  at: number;
  /** When the limit resets. Absent when nobody said. */
  resetsAt?: number;
  /** When the app tries again. Absent once it has given up on that. */
  nextAt?: number;
  /** How many times in a row it was refused without a time to wait for. */
  tries: number;
  credits?: boolean;
}

/** Saved with a job a usage limit stopped, until its sessions work again. */
export interface JobPause {
  at: number;
  /** Its sessions that were refused. */
  sessions: string[];
  /** The user doesn't want it to continue by itself. */
  off?: boolean;
}

/** What the window shows of a pause. Worked out for each snapshot, and never saved. */
export interface BotLimit {
  resetsAt?: number;
  /** Set while no reset is known: when the app tries again. */
  triesAt?: number;
  /** It may take the user to go on: paid use ran out without a reset, or it has lasted too long. */
  needsYou?: 'credits' | 'lasting';
  off?: boolean;
}

const MINUTE = 60_000;
/** Without a known reset the app tries again after this long, then at the last of these again and again. */
export const LIMIT_RETRIES = [15, 30, 60, 120, 240].map((minutes) => minutes * MINUTE);
/** Longer than any weekly limit. After that it is the user's move. */
export const LIMIT_GIVE_UP = 8 * 24 * 60 * MINUTE;
/** How long after a reset the app tries, at least and at most. A provider's clock and this PC's are never quite the same. */
export const LIMIT_MARGIN = [MINUTE, 2 * MINUTE] as const;
/** How far apart whatever waited on one account goes on, at least and at most. */
export const LIMIT_GAP = [15_000, 30_000] as const;

/** When it goes on, in this PC's own time. `behind`: it has work in the background, which it lets end first. */
export function limitWhen({ resetsAt, triesAt, needsYou }: BotLimit, now = Date.now(), goesOn = 'continues', behind = false): string {
  if (needsYou === 'lasting') return 'waits for you';
  if (resetsAt !== undefined && resetsAt > now) return `${goesOn} at ${clockTime(resetsAt, now)}`;
  if (triesAt !== undefined && triesAt > now) return `reset time unknown, tries again at ${clockTime(triesAt, now)}`;
  return behind ? `${goesOn} once its background work is done` : `${goesOn} in a moment`;
}

/** One line, the same on a job's card, in the strip and in the chat. */
export function limitText(limit: BotLimit | undefined, now = Date.now(), behind = false): string {
  if (limit?.off) return 'Paused: usage limit · won’t continue by itself';
  if (limit?.needsYou === 'credits') return `Out of paid usage. Add credits, raise the limit or switch account, then choose “Continue now”.${limit.triesAt !== undefined && limit.triesAt > now ? ` Tries again at ${clockTime(limit.triesAt, now)}.` : ''}`;
  if (limit?.needsYou) return 'The usage limit has lasted for over a week. Check your account, then choose “Continue now”.';
  return `Paused: usage limit · ${limitWhen(limit ?? {}, now, undefined, behind)}`;
}

/** For the sidebar, which cuts a line short: the time comes first. */
export function limitShort(limit: BotLimit, now = Date.now(), behind = false): string {
  if (limit.off) return 'Paused by you · usage limit';
  if (limit.needsYou) return limit.needsYou === 'credits' ? 'Out of paid usage' : 'Usage limit needs you';
  if (limit.resetsAt !== undefined && limit.resetsAt > now) return `Paused until ${clockTime(limit.resetsAt, now)} · usage limit`;
  return limit.triesAt !== undefined && limit.triesAt > now ? `Paused, tries at ${clockTime(limit.triesAt, now)} · usage limit` : behind ? 'Continues after its background work · usage limit' : 'Continues in a moment · usage limit';
}
