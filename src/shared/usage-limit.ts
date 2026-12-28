/**
 * A model refused a turn because a usage limit is reached. What the harness reports as data comes
 * first; this reads the rest from the few messages harnesses are known to end such a turn with. A
 * time that isn't stated in full stays unknown: nothing here guesses one.
 */
import type { TranscriptItem } from './transcript-types';

export interface UsageLimit {
  /** When it resets, in epoch milliseconds. Absent when nobody said. */
  resetsAt?: number;
  window?: 'session' | 'weekly';
  /** Only models with this in their id are refused, such as `opus`. Absent: everything on the account is. */
  model?: string;
  /** Paid use ran out, or reached what someone allowed for it, and no reset was named. So it may take the user to go on. */
  credits?: boolean;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A clock may be a little off, and a message a little old. */
const SLACK = 10 * MINUTE;
/** No known window is longer than a month. */
const LONGEST = 32 * DAY;

/** A reset that can be true, seen from the moment of the refusal. */
export const isResetTime = (value: number, at: number): boolean => Number.isFinite(value) && value > at - SLACK && value < at + LONGEST;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const FAMILY = /\b(opus|sonnet|haiku|fable)\b/i;
/** "You've hit your 5-hour limit", "You've hit your limit", "You've hit your Opus limit", "You've hit your team's shared budget". */
const HIT = /\byou(?:['’]ve| have) (?:hit|reached) your ((?:[\w'’-]+ ){0,4})(limit|budget)\b/i;
const REACHED = /\busage limit (?:has been |is )?reached\b(?:\|(\d{10})\b)?/i;
const NO_CREDITS = /\bout of (?:extra )?usage\b/i;
/** What someone set for paid use, and can raise. */
const SPENDING = /\b(?:spend|spending|monthly)\b/;
/** Claude Code: `resets 1:50am (Asia/Singapore)`, a day ahead `resets Nov 5, 3pm (…)`, next year `resets Jan 2, 2027, 3pm (…)`. */
const RESETS = /\bresets (?:([A-Z][a-z]{2}) (\d{1,2}),(?: (\d{4}),)? (?:at )?)?(\d{1,2})(?::(\d{2}))? ?([ap]m) \(([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*)\)/i;
/** Pi, about a ChatGPT plan. */
const TRY_AGAIN = /\btry again in ~?(\d{1,5}) min\b/i;

interface Wall { year: number; month: number; day: number; hour: number; minute: number }

function wallAt(ms: number, zone: string): Wall {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(ms);
  const read = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((part) => part.type === type)?.value);
  return { year: read('year'), month: read('month'), day: read('day'), hour: read('hour'), minute: read('minute') };
}

const asUtc = ({ year, month, day, hour, minute }: Wall): number => Date.UTC(year, month - 1, day, hour, minute);

/** The moment a clock in that zone shows this. Shown twice when clocks go back, it is the later one. */
function momentOf(wall: Wall, zone: string): number | undefined {
  const shown = asUtc(wall);
  const moments = [-DAY, DAY].map((around) => shown - (asUtc(wallAt(shown + around, zone)) - (shown + around)));
  const right = moments.filter((moment) => asUtc(wallAt(moment, zone)) === shown);
  return right.length ? Math.max(...right) : undefined;
}

function statedReset(text: string, at: number, window: UsageLimit['window']): number | undefined {
  const found = RESETS.exec(text);
  if (!found) return undefined;
  const [, monthName, dayText, yearText, hourText, minuteText, half, zone = ''] = found;
  const [hour12, minute] = [Number(hourText), Number(minuteText ?? 0)];
  if (hour12 < 1 || hour12 > 12 || minute > 59) return undefined;
  const hour = hour12 % 12 + (half?.toLowerCase() === 'pm' ? 12 : 0);
  let today: Wall;
  try { today = wallAt(at, zone); } catch { return undefined; }
  if (monthName) {
    const month = MONTHS.indexOf(monthName.toLowerCase()) + 1;
    if (!month) return undefined;
    const moment = momentOf({ year: Number(yearText ?? today.year), month, day: Number(dayText), hour, minute }, zone);
    return moment !== undefined && isResetTime(moment, at) ? moment : undefined;
  }
  // Only a time of day: the next time a clock there shows it.
  for (const ahead of [-1, 0, 1]) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + ahead));
    const moment = momentOf({ year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour, minute }, zone);
    if (moment === undefined || moment <= at - SLACK) continue;
    // A 5-hour window can't end later than that, so then the message is an old one.
    return window === 'session' && moment > at + 5 * HOUR + SLACK ? undefined : moment;
  }
  return undefined;
}

/** What an error says about a usage limit, or nothing when it is about anything else. `at`: when it was said. */
export function readUsageLimit(text: string | undefined, at: number): UsageLimit | undefined {
  if (!text) return undefined;
  const hit = HIT.exec(text);
  const reached = REACHED.exec(text);
  const label = hit?.[1]?.trim().toLowerCase() ?? '';
  const broke = NO_CREDITS.test(text) || SPENDING.test(label) || hit?.[2]?.toLowerCase() === 'budget';
  // Fast mode, a context window or a rate has a limit of its own, which is not about how much was used.
  if (!reached && !broke && (!hit || /\b(?:fast|context|rate|token|request)\b/.test(label))) return undefined;
  const model = FAMILY.exec(label)?.[1]?.toLowerCase();
  const window = /\b(?:session|5-hour)\b/.test(label) ? 'session' as const : /\bweekly\b/.test(label) || model ? 'weekly' as const : undefined;
  const epoch = reached?.[1] ? Number(reached[1]) * 1000 : undefined;
  const wait = TRY_AGAIN.exec(text)?.[1];
  const resetsAt = epoch !== undefined ? isResetTime(epoch, at) ? epoch : undefined
    : wait !== undefined ? Number(wait) * MINUTE < LONGEST ? at + Number(wait) * MINUTE : undefined : statedReset(text, at, window);
  return {
    ...(resetsAt !== undefined ? { resetsAt } : {}), ...(window ? { window } : {}), ...(model ? { model } : {}),
    ...(broke && resetsAt === undefined ? { credits: true } : {})
  };
}

export type LimitedTurn = Pick<Extract<TranscriptItem, { kind: 'turn' }>, 'status' | 'error' | 'limit' | 'ts'>;

/** The usage limit that ended this turn, if that is what ended it. */
export const usageLimitOf = (turn: LimitedTurn, at = turn.ts): UsageLimit | undefined =>
  turn.status === 'failed' ? turn.limit ?? readUsageLimit(turn.error, at) : undefined;

/** A moment as people say it, in this PC's own time: the time alone within a day, then with the weekday or the date. */
export function clockTime(at: number, now = Date.now()): string {
  const away = at - now;
  const time = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (away > -12 * HOUR && away < DAY) return time;
  return `${new Date(at).toLocaleDateString([], away > 0 && away < 6 * DAY ? { weekday: 'short' } : { month: 'short', day: 'numeric' })}, ${time}`;
}
