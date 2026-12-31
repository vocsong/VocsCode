/**
 * Notices by itself when an open job stands still, and has its bot told once. It looks at what the app knows
 * anyway: events of its sessions, what they have in the background, and what their processes do. No model runs
 * for it. It says what was seen, never that something is dead, and in doubt it says nothing.
 */
import { background, span } from '../../shared/bot-activity';
import { isOpenJob, isPaused, isWorking, type BotJob } from '../../shared/bots';
import type { OngoingItem } from '../../shared/ongoing';
import type { SessionEvent, SessionMeta } from '../../shared/types';
import { errorMessage } from '../util/async';
import type { BotContext, NewEvent } from './context';
import type { BotState } from './store';

const MINUTE_MS = 60_000;
/** For how long the last sign of a command that can't be seen is still shown. */
const UNSEEN_MS = 5 * MINUTE_MS;
/** Its bot is told three of them. */
const LABELS = 20;

/** How long is too long. Each is well past what the same thing takes when all is well, since a needless wake costs a turn. */
export const STALL = {
  /** A turn without a word, a tool result or a busy process. Models think for minutes, and a command in a turn is stopped after ten by default. */
  turnMs: 30 * MINUTE_MS,
  /** A background command or helper without any sign. Builds and downloads can be quiet, but they use the processor or start something. */
  backgroundMs: 60 * MINUTE_MS,
  /** Background work is over and no turn follows. An agent goes on within seconds; this leaves room for an overloaded model. */
  followMs: 5 * MINUTE_MS,
  /** Nothing runs, and the bot has read the last report and done nothing with it. */
  idleMs: 30 * MINUTE_MS,
  /** A longer gap between two looks means that the PC slept, and that time counts for nothing. */
  sleptMs: 5 * MINUTE_MS
} as const;

/** By its name something that runs until it is ended, so being quiet says nothing about it. Only a guess, and it only ever keeps the app from speaking up. */
const ENDLESS = /\b(?:dev|serve|server|timer|(?:npm|pnpm|yarn|bun)(?: run)? start|watch(?:er|ing)?|preview|storybook|tunnel|tail|monitor|listen(?:er)?)\b/i;
/** Quiet until its time comes, or until something happens elsewhere. */
const WAITS_BY_NATURE = /schedule|cron|timer|wakeup|monitor/i;
const mayBeQuiet = (item: OngoingItem): boolean => item.kind === 'task' && ENDLESS.test(item.label) || WAITS_BY_NATURE.test(item.detail ?? '');

/** Something the agent, or a command of it, did. Settings, notes from the app and a session going away are not. */
const isLife = (event: SessionEvent): boolean => {
  switch (event.type) {
    case 'item.upsert': return event.item.kind !== 'info';
    case 'status': return event.status === 'running' || event.status === 'starting' || event.status === 'awaiting' || event.status === 'idle';
    case 'item.delta': case 'approval.request': case 'approval.resolved': case 'usage': case 'subagent': case 'subagent.run': case 'ongoing': return true;
    default: return false;
  }
};

/** A question mark that ends something, unlike the one in a link. */
const ASKS = /\?(?=[\s*_)"”’]|$)/;

interface Seen {
  /** The last sign of life, as the user is shown it. */
  at?: number;
  /** Since when it has been quiet while the app could tell. */
  since: number;
  /** What it had in the background when the app last looked. */
  running: ReadonlyMap<string, string>;
  /** The last thing its commands did that was counted. */
  sign?: number;
  /** What its commands do can't be seen right now. */
  blind?: boolean;
  /** Since when its harness tells of nothing that runs. */
  over?: number;
  /** What of that is over without a turn having followed, and since when. */
  ended?: { labels: string[]; since: number };
}

type Kind = 'turn' | 'background' | 'ended' | 'idle';

export interface WatchedJobs {
  /** It is being started, written to or reported on, so more is coming. */
  isExpected: (job: BotJob) => boolean;
  /** A usage limit stopped it, and that is over now. */
  mayContinue: (job: BotJob) => boolean;
  /** The user stopped this session, maybe a moment before that is saved. */
  isStopped: (sessionId: string) => boolean;
  tell: (news: NewEvent, change: (draft: BotState) => void) => Promise<void>;
}

const inTurn = ({ status }: SessionMeta): boolean => status === 'running' || status === 'starting' || status === 'awaiting';
const named = (labels: readonly string[]): string => labels.slice(0, 3).join(', ') + (labels.length > 3 ? ` and ${labels.length - 3} more` : '');

export class JobWatch {
  private readonly seen = new Map<string, Seen>();
  /** Since when a job has had nothing going on and nobody at it. */
  private readonly idle = new Map<string, number>();
  /** What is being saved right now, by job. */
  private readonly telling = new Map<string, Set<string>>();
  private lastLook?: number;

  constructor(private readonly ctx: BotContext, private readonly jobs: WatchedJobs) {}

  private of(sessionId: string): Seen {
    const known = this.seen.get(sessionId);
    if (known) return known;
    const fresh: Seen = { since: this.ctx.now(), running: new Map() };
    this.seen.set(sessionId, fresh);
    return fresh;
  }

  /** Every event of a job's session, so this has to stay cheap. */
  onEvent(sessionId: string, event: SessionEvent): void {
    if (isLife(event)) this.alive(this.of(sessionId), this.ctx.now());
  }

  private alive(seen: Seen, at: number): void {
    seen.at = Math.max(seen.at ?? 0, at);
    seen.since = Math.max(seen.since, at);
  }

  /** What the transcript knows from before the app started. */
  remember(sessionId: string, at: number | undefined): void {
    const seen = this.of(sessionId);
    if (at !== undefined) seen.at = Math.max(seen.at ?? 0, at);
  }

  /** Its next turn has begun, so whatever stood still has gone on. */
  began(sessionId: string): void { delete this.of(sessionId).ended; }

  /** Call whenever a job's session changed. */
  changed(meta: SessionMeta): void {
    const seen = this.of(meta.id);
    const running = new Map(background([meta]).map(({ id, label }) => [id, label.replace(/\s+/g, ' ').trim().slice(0, 200)]));
    if (inTurn(meta) || running.size) delete seen.over;
    else seen.over ??= this.ctx.now();
    const over = [...seen.running].filter(([id]) => !running.has(id)).map(([, label]) => label);
    seen.running = running;
    // In a turn its agent hears of it right there. What the user stopped is meant to be over.
    if (over.length && !inTurn(meta) && !this.jobs.isStopped(meta.id)) seen.ended = { labels: [...seen.ended?.labels ?? [], ...over].slice(-LABELS), since: this.ctx.now() };
  }

  activeAt(job: BotJob): number | undefined {
    const times = job.sessionIds.flatMap((id) => this.seen.get(id)?.at ?? []);
    if (!times.length) return undefined;
    const at = Math.max(...times);
    // Of a command that can't be seen, an old sign would only look as if it had stopped.
    const unseen = this.ctx.now() - at > UNSEEN_MS && this.ctx.sessionsOf(job).some((meta) => this.seen.get(meta.id)?.blind && background([meta]).length);
    return unseen ? undefined : at;
  }

  /** What its sessions left running that no harness told of. */
  left(job: BotJob): string[] {
    return job.sessionIds.flatMap((id) => {
      const meta = this.ctx.deps.sessions.get(id);
      // Of a session that is gone or at work, only what is known to have outlived a stop: the rest may be part of its turn.
      const over = meta && !inTurn(meta) ? this.seen.get(id)?.over ?? Infinity : Infinity;
      return this.ctx.deps.leftRunning?.(id, over) ?? [];
    });
  }

  /** Something it is told of right now is not on file yet. */
  isTelling(jobId: string): boolean { return this.telling.has(jobId); }

  /** Its bot was told that it is quiet, and it still is, or is again. */
  isStuck(job: BotJob): boolean {
    return !this.isOnHold(job) && !!job.stalls?.some(({ key }) => {
      const [kind, sessionId = ''] = key.split(':');
      const meta = this.ctx.deps.sessions.get(sessionId);
      const quiet = this.ctx.now() - (this.seen.get(sessionId)?.since ?? Infinity);
      return !!meta && !this.isWaiting(job, meta) && (kind === 'turn' ? inTurn(meta) && quiet >= STALL.turnMs : kind === 'background' && background([meta]).length > 0 && quiet >= STALL.backgroundMs);
    });
  }

  /**
   * It stands still on purpose: the user stopped it, or it waits for them or for a usage limit to reset. Any other such reason belongs here and
   * nowhere else. A job on hold is never stalled, and its clock stands still.
   */
  private isOnHold(job: BotJob): boolean {
    const sessions = this.ctx.sessionsOf(job);
    if (job.attention || sessions.some((meta) => meta.status === 'awaiting')) return true;
    if (isPaused(job) && sessions.every((meta) => this.isWaiting(job, meta))) return true;
    return (!!job.stopped || sessions.some((meta) => this.jobs.isStopped(meta.id))) && !this.worksOn(job);
  }

  /**
   * This session of a paused job waits, whatever another one is doing. Not in a turn, and not once the limit is over and the job
   * goes on only when this session's work in the background is done: if that hangs, nothing else would ever say so.
   */
  private isWaiting(job: BotJob, meta: SessionMeta): boolean {
    return isPaused(job) && !inTurn(meta) && !(this.jobs.mayContinue(job) && isWorking(meta));
  }

  /** One of its sessions was not stopped and is still at work, whatever became of the others. */
  worksOn(job: BotJob): boolean {
    return this.ctx.sessionsOf(job).some((meta) => !this.jobs.isStopped(meta.id) && (inTurn(meta) || background([meta]).length > 0));
  }

  /** News of a standstill waits while the job is on hold. It is taken back if the job goes on after that. */
  holdsBack(event: Pick<NewEvent, 'key' | 'jobId'>): boolean {
    const job = isStallNews(event) && event.jobId ? this.ctx.findJob(event.jobId) : undefined;
    return !!job && (this.isOnHold(job) || this.ctx.sessionsOf(job).some((meta) => event.key.endsWith(`:${meta.id}`) && this.isWaiting(job, meta)));
  }

  /** This much time went by that says nothing about it. */
  private skip(seen: Seen, ms: number, now: number): void {
    seen.since = Math.min(now, seen.since + ms);
    if (seen.ended) seen.ended.since = Math.min(now, seen.ended.since + ms);
  }

  /** Looks at every open job. */
  look(): void {
    const now = this.ctx.now();
    const gap = now - (this.lastLook ?? now);
    // Below zero: someone set the clock back.
    const slept = gap > STALL.sleptMs || gap < 0 ? gap : 0;
    this.lastLook = now;
    if (slept) {
      for (const seen of this.seen.values()) {
        this.skip(seen, slept, now);
        if (seen.at !== undefined) seen.at = Math.min(now, seen.at);
      }
      for (const [id, since] of this.idle) this.idle.set(id, Math.min(now, since + slept));
    }
    const open = this.ctx.state.jobs.filter((job) => isOpenJob(job) && !job.ended);
    const sessions = new Set(open.flatMap((job) => job.sessionIds));
    for (const id of this.seen.keys()) if (!sessions.has(id)) this.seen.delete(id);
    for (const id of this.idle.keys()) if (!open.some((job) => job.id === id)) this.idle.delete(id);
    for (const job of open) this.lookAt(job, now, slept ? 0 : gap);
  }

  /** `passed`: since the last look, unless that is accounted for. */
  private lookAt(job: BotJob, now: number, passed: number): void {
    const sessions = this.ctx.sessionsOf(job);
    for (const meta of sessions) this.lookForLife(meta, now);
    const nothing = () => { this.idle.delete(job.id); };
    if (!sessions.length) return nothing();
    if (this.isOnHold(job)) {
      for (const meta of sessions) this.skip(this.of(meta.id), passed, now);
      return nothing();
    }
    for (const meta of sessions) {
      const seen = this.of(meta.id);
      if (this.isWaiting(job, meta)) {
        this.skip(seen, passed, now);
        continue;
      }
      const quiet = now - seen.since;
      const which = sessions.length > 1 ? `Session ${job.sessionIds.indexOf(meta.id) + 1}` : 'Its session';
      if (inTurn(meta)) {
        if (quiet >= STALL.turnMs) this.stall(job, 'turn', meta.id, `${which} has been in the middle of a turn for ${span(quiet)} without a word, a tool result or a command that did anything. It may be stuck, or wait for something slow.`);
        continue;
      }
      const running = background([meta]);
      const awaited = running.filter((item) => !mayBeQuiet(item));
      if (awaited.length) {
        if (quiet >= STALL.backgroundMs) this.stall(job, 'background', meta.id, `${which} still has this running in the background: ${named(awaited.map((item) => `${item.label} (${span(now - item.startedAt) || 'just started'})`))}. For ${span(quiet)} the app has seen no sign of it: no output, no processor use, no new process. It may wait for input, hang, or just be slow.`);
      } else if (seen.ended && !running.length && now - Math.max(seen.ended.since, seen.since) >= STALL.followMs && this.isFree(job)) {
        const { labels, since } = seen.ended;
        this.unlessAtIt(job, (current) => this.isFree(current), () => this.stall(job, 'ended', meta.id, `This was running in the background and has been over, or gone, for ${span(now - since)}: ${named(labels)}. The job did not go on after that. It may have finished or stopped halfway.`));
      }
    }
    if (!this.isIdle(job, sessions)) return nothing();
    // Something that detached itself may still be at work.
    const since = Math.max(this.idle.get(job.id) ?? now, ...sessions.map((meta) => this.of(meta.id).since));
    this.idle.set(job.id, since);
    if (now - since < STALL.idleMs) return;
    const left = this.left(job);
    this.unlessAtIt(job, (current) => this.isIdle(current, this.ctx.sessionsOf(current)), () => this.stall(job, 'idle', '', `Nothing has happened in it for ${span(now - since)}, and ${left.length ? `all that still runs is what it left behind: ${named(left)}` : 'nothing of it runs'}. ${job.hold ? `You put it on hold: ${job.hold.why}. If that is over, message it. If not, leave it on hold.` : 'It has no open pull request, and you have done nothing with its last report.'}`));
  }

  /** Processes say more than events: a build that prints nothing still works. */
  private lookForLife(meta: SessionMeta, now: number): void {
    const seen = this.of(meta.id);
    const sign = this.ctx.deps.lastSign ? this.ctx.deps.lastSign(meta.id) : { at: 0, clear: true };
    // What can't be seen is not called quiet, and neither is a command whose process the app never found.
    seen.blind = !sign?.clear || !sign.at && background([meta]).some((item) => item.detail === 'local_bash');
    if (seen.blind) seen.since = now;
    if (!sign || sign.at === seen.sign) return;
    seen.sign = sign.at;
    // After the clock was set back, one from before that lies ahead.
    this.alive(seen, Math.min(sign.at, now));
  }

  /** Nothing is about to happen in it, and no pull request waits. */
  private isFree(job: BotJob): boolean {
    return job.pr?.state !== 'open' && !job.outbox?.length && !Object.keys(job.briefs ?? {}).length && !this.jobs.isExpected(job);
  }

  /** Nothing runs either, and its bot has read its report and is free. */
  private isIdle(job: BotJob, sessions: readonly SessionMeta[]): boolean {
    // It was told about this very standstill already.
    if (job.stalls?.length || !this.isFree(job) || sessions.some((meta) => inTurn(meta) || !!meta.queued) || background(sessions).length) return false;
    const bot = this.ctx.bot(job.botId);
    if (bot.proactivity === 'off' || !bot.chatSessionId || this.ctx.state.events.some((event) => event.jobId === job.id && !event.quiet)) return false;
    const chat = this.ctx.deps.sessions.routineState(bot.chatSessionId);
    return chat === 'idle' || chat === 'stopped';
  }

  /** Reading whether its bot is at it takes a moment, in which the job can go on or be stopped. */
  private unlessAtIt(job: BotJob, stands: (current: BotJob) => boolean, tell: () => void): void {
    const life = () => JSON.stringify(job.sessionIds.map((id) => [this.of(id).since, this.ctx.deps.sessions.get(id)?.status]));
    const before = life();
    void this.nobodyAtIt(job).then((nobody) => {
      const current = this.ctx.findJob(job.id);
      if (nobody && current && !current.ended && !this.isOnHold(current) && stands(current) && life() === before) tell();
    }).catch(this.warn(job.id));
  }

  /** Its bot has not asked the user something that is still open, and has not set itself a reminder. */
  private async nobodyAtIt(job: BotJob): Promise<boolean> {
    const chat = this.ctx.bot(job.botId).chatSessionId;
    if (!chat) return false;
    const reminded = (await this.ctx.deps.routines.list(chat)).some((routine) => routine.sessionId === chat && routine.kind === 'in' && !routine.paused);
    if (reminded) return false;
    const items = await this.ctx.deps.sessions.transcript(chat);
    const wrote = items.findLastIndex((item) => item.kind === 'user' && !item.bot && !item.routine);
    return !items.slice(wrote + 1).some((item) => item.kind === 'assistant' && ASKS.test(item.text));
  }

  private warn(jobId: string) {
    return (error: unknown) => this.ctx.deps.log('warn', `bots: ${jobId} standstill: ${errorMessage(error)}`);
  }

  /** Saved in one step with the news of it, so a restart repeats neither. */
  private stall(job: BotJob, kind: Kind, sessionId: string, seen: string): void {
    const key = `${kind}:${sessionId}`;
    const telling = this.telling.get(job.id) ?? new Set<string>();
    if (telling.has(key) || this.ctx.findJob(job.id)?.stalls?.some((stall) => stall.key === key)) return;
    this.telling.set(job.id, telling.add(key));
    const at = this.ctx.now();
    void this.jobs.tell({
      botId: job.botId, jobId: job.id, key: `${STALL_NEWS}${job.id}:${key}`, title: `${job.id} · ${job.title}`,
      text: `The app noticed this by itself, and says it once. ${seen}\nLook into it with read_job. If the job should go on, message it; in the middle of a turn it gets that only once the turn is over. Report new findings or decisions promptly. The app already noted the progress check in the Jobs list; call nothing_to_report only if there is nothing to add.`
    }, this.ctx.jobChange(job.id, (draft) => { draft.stalls = [...draft.stalls ?? [], { key, at }]; }))
      .catch(this.warn(job.id)).finally(() => {
        telling.delete(key);
        if (!telling.size) this.telling.delete(job.id);
      });
  }
}

/** What a bot is told of a job that stands still. It is outdated once that session goes on, or the job is stopped. */
const STALL_NEWS = 'stall:';
export const isStallNews = ({ key }: Pick<NewEvent, 'key'>): boolean => key.startsWith(STALL_NEWS);
/** That of one session, and that of the job as a whole. Without a session, everything. */
export const isStallOf = (key: string, sessionId?: string): boolean => sessionId === undefined || key.endsWith(`:${sessionId}`) || key.endsWith('idle:');
