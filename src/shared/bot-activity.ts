/** What a job is doing right now, and since when: work in the background, signs of life, and who acts next once nothing runs. */
import type { BotJob } from './bots';
import type { OngoingItem } from './ongoing';
import type { SessionMeta } from './session-types';

type SessionState = Pick<SessionMeta, 'status' | 'ongoing' | 'queued'>;

/** What only the running app knows of a job. */
export interface BotJobLive {
  /** What it has to be told is on its way, also while its session is ready for it but has not begun. */
  starting?: true;
  /** Its commit is under review, or a review waits to go on. */
  reviewing?: true;
  /** Its review is not over, and waits because the user paused it. */
  reviewPaused?: true;
  /** When something last happened in it: output, a tool call, a turn, or a command of it that did something. */
  activeAt?: number;
  /** Nothing runs and its bot is not at it, so it is the user's move. `unread`: its bot hears the last report only once the user writes. `bot`: no, its bot holds it and can still be woken to go on. */
  next?: 'you' | 'unread' | 'bot';
  /** It is at work, but has shown no sign of life for so long that its bot was told. */
  stuck?: boolean;
  /** Processes its sessions left running that no harness told of, by name. Nobody hears when they end, so it is still somebody's move. */
  left?: string[];
  /** It was stopped, but what it had running could not be read, so some of it may run on. */
  unsure?: true;
}

/** A turn is running or about to. */
export const inTurn = (session: SessionState): boolean => session.status === 'running' || session.status === 'starting' || !!session.queued;

/** Everything these sessions have running in the background, longest first, whether or not anybody waits for it. What has to wait is decided by `isWorking`. */
export const background = (sessions: readonly SessionState[]): OngoingItem[] =>
  sessions.flatMap((session) => session.ongoing ?? []).filter((item) => item.kind !== 'hook').sort((a, b) => a.startedAt - b.startedAt);

/** "25m", "1h 5m", "3d". Nothing under a minute. */
export function span(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return '';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `${Math.floor(hours / 24)}d`;
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}

const LABEL = 80;
const short = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > LABEL ? `${flat.slice(0, LABEL - 1)}…` : flat;
};
export const line = (...parts: (string | false | undefined)[]): string => parts.filter(Boolean).join(' · ');

/** "Working in the background · 25m · npm run draw" */
export function backgroundLine(items: readonly OngoingItem[], now: number): string {
  const [first] = items;
  if (!first) return '';
  return line('Working in the background', span(now - first.startedAt), `${short(first.label)}${items.length > 1 ? ` and ${items.length - 1} more` : ''}`);
}

/** When something last happened in a job, if the app knows. */
export function lastActivity({ live }: BotJob, now = Date.now()): string {
  if (live?.activeAt === undefined) return '';
  const ago = span(now - live.activeAt);
  return line(`last activity ${ago ? `${ago} ago` : 'just now'}`, live.stuck && 'may be stuck');
}

/** "Still running: vite", for what its harness knows nothing of. */
export const leftLine = (live: BotJobLive | undefined): string =>
  line(live?.unsure && 'What it started may still be running: the app could not check', live?.left?.length ? `Still running: ${live.left.slice(0, 2).map(short).join(', ')}${live.left.length > 2 ? ` and ${live.left.length - 2} more` : ''}` : '');

/** Nothing runs and the bot does nothing about it, so this says who can. */
export function idleLine({ live, stopped, stalls, hold }: BotJob): string {
  if (stopped) return 'Stopped. Write to the bot to carry on.';
  if (live?.reviewPaused && live.next === 'you') return 'You paused its review. Choose “Continue review” to go on.';
  const ended = stalls?.some(({ key }) => key.startsWith('ended:')) ? ' What it had in the background is over, and it did not go on.' : hold ? ` The bot put it on hold (${hold.why}), but can’t go on by itself.` : '';
  return `${live?.left?.length ? '' : 'Nothing is running.'}${ended} ${live?.next === 'unread' ? 'The bot reads the last report when you write to it.' : 'Write to the bot to carry on.'}`.trim();
}

/** The same for a job its bot holds on purpose. It never says that anything runs. */
export const holdLine = ({ hold }: BotJob): string => `On hold by the bot${hold ? `: ${hold.why}` : ''}`;

/** The word for a job that is at work, where a list has room for one word only. */
export function livePhase(job: BotJob, status: 'working' | 'background', sessions: readonly SessionState[], now: number): string | undefined {
  if (job.live?.stuck) return 'May be stuck';
  return status === 'background' ? line('In background', span(now - (background(sessions)[0]?.startedAt ?? now))) : undefined;
}
