/**
 * Notices by itself when an open job stands still, and has its bot told once. It looks at what the app knows
 * anyway: events of its sessions, what they have in the background, and what their processes do. No model runs
 * for it. It says what was seen, never that something is dead, and in doubt it says nothing.
 */
import { background, isOpenJob, isServer, span, type BotJob } from '../../shared/bots';
import type { OngoingItem } from '../../shared/ongoing';
import type { SessionEvent, SessionMeta } from '../../shared/types';
import { errorMessage } from '../util/async';
import type { BotContext, NewEvent } from './context';
import type { BotState } from './store';

const MINUTE_MS = 60_000;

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
const ENDLESS = /\b(?:dev|serve|server|(?:npm|pnpm|yarn|bun)(?: run)? start|watch(?:er|ing)?|preview|storybook|tunnel|tail|monitor|listen(?:er)?)\b/i;
/** Quiet until its time comes, or until something happens elsewhere. */
const WAITS_BY_NATURE = /schedule|cron|timer|wakeup|monitor/i;
const isEndless = (item: OngoingItem): boolean => item.kind === 'task' && ENDLESS.test(item.label);
const mayBeQuiet = (item: OngoingItem): boolean => isEndless(item) || WAITS_BY_NATURE.test(item.detail ?? '');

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
  /** What of that is over without a turn having followed, and since when. */
  ended?: { labels: string[]; since: number };
}

type Kind = 'turn' | 'background' | 'ended' | 'idle';

export interface WatchedJobs {
  /** It is being started, written to or reported on, so more is coming. */
  isExpected: (job: BotJob) => boolean;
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
  private readonly telling = new Set<string>();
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
    const over = [...seen.running].filter(([id]) => !running.has(id)).map(([, label]) => label);
    seen.running = running;
    // In a turn its agent hears of it right there. What the user stopped is meant to be over.
    if (over.length && !inTurn(meta) && !this.jobs.isStopped(meta.id)) seen.ended = { labels: [...seen.ended?.labels ?? [], ...over], since: this.ctx.now() };
  }

  activeAt(job: BotJob): number | undefined {
    const times = job.sessionIds.flatMap((id) => this.seen.get(id)?.at ?? []);
    return times.length ? Math.max(...times) : undefined;
  }

  /** Its bot was told that it is quiet, and it still is. */
  isStuck(job: BotJob): boolean {
    return !!job.stalls?.some(({ key, at }) => {
      const [kind, sessionId = ''] = key.split(':');
      return (kind === 'turn' || kind === 'background') && (this.seen.get(sessionId)?.at ?? 0) <= at;
    });
  }

  /** Looks at every open job. */
  look(): void {
    const now = this.ctx.now();
    const slept = this.lastLook === undefined || now - this.lastLook <= STALL.sleptMs ? 0 : now - this.lastLook;
    this.lastLook = now;
    if (slept) {
      for (const seen of this.seen.values()) {
        seen.since = Math.min(now, seen.since + slept);
        if (seen.ended) seen.ended.since = Math.min(now, seen.ended.since + slept);
      }
      for (const [id, since] of this.idle) this.idle.set(id, Math.min(now, since + slept));
    }
    const open = this.ctx.state.jobs.filter((job) => isOpenJob(job) && !job.ended);
    const sessions = new Set(open.flatMap((job) => job.sessionIds));
    for (const id of this.seen.keys()) if (!sessions.has(id)) this.seen.delete(id);
    for (const id of this.idle.keys()) if (!open.some((job) => job.id === id)) this.idle.delete(id);
    for (const job of open) this.lookAt(job, now);
  }

  private lookAt(job: BotJob, now: number): void {
    const sessions = this.ctx.sessionsOf(job);
    for (const meta of sessions) this.lookForLife(meta.id, now);
    const nothing = () => { this.idle.delete(job.id); };
    // It waits for the user, or the user wants it that way.
    if (!sessions.length || job.stopped || job.attention || sessions.some((meta) => meta.status === 'awaiting' || this.jobs.isStopped(meta.id))) return nothing();
    for (const meta of sessions) {
      const seen = this.of(meta.id);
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
      } else if (seen.ended && now - seen.ended.since >= STALL.followMs && !this.jobs.isExpected(job)) {
        this.stall(job, 'ended', meta.id, `This was running in the background and is over, or gone: ${named(seen.ended.labels)}. The job did not go on after that. It may have finished or stopped halfway.`);
      }
    }
    if (!this.isIdle(job, sessions, now)) return nothing();
    const since = this.idle.get(job.id);
    if (since === undefined) this.idle.set(job.id, now);
    else if (now - since >= STALL.idleMs) {
      // Once more after as long, in case what it waits for now comes to nothing.
      this.idle.set(job.id, now);
      void this.nobodyAtIt(job).then((stands) => {
        const current = this.ctx.findJob(job.id);
        const left = background(sessions).map(({ label }) => label);
        // Reading that took a moment.
        if (stands && current && !current.ended && !current.stopped && !current.attention && this.isIdle(current, this.ctx.sessionsOf(current), this.ctx.now())) this.stall(job, 'idle', '', `Nothing of it has run for ${span(now - since)}${left.length ? `, except for what it left running: ${named(left)}` : ''}. It has no open pull request, and you have done nothing with its last report.`);
      }).catch(this.warn(job.id));
    }
  }

  /** Processes say more than events: a build that prints nothing still works. */
  private lookForLife(sessionId: string, now: number): void {
    const seen = this.of(sessionId);
    const sign = this.ctx.deps.lastSign ? this.ctx.deps.lastSign(sessionId) : 0;
    // What can't be seen is not called quiet.
    if (sign === undefined) seen.since = now;
    else if (sign > (seen.at ?? 0)) this.alive(seen, sign);
  }

  /** Nothing runs or is about to, nothing waits for the user, and its bot has read its report and is free. */
  private isIdle(job: BotJob, sessions: readonly SessionMeta[], now: number): boolean {
    // It was told about this very standstill already.
    if (job.stalls?.length || job.pr?.state === 'open' || job.outbox?.length || Object.keys(job.briefs ?? {}).length || this.jobs.isExpected(job)) return false;
    const left = (meta: SessionMeta) => background([meta]).every((item) => isEndless(item) && isServer(item, now) && now - this.of(meta.id).since >= STALL.idleMs);
    if (sessions.some((meta) => inTurn(meta) || !!meta.queued || !left(meta))) return false;
    const bot = this.ctx.bot(job.botId);
    if (bot.proactivity === 'off' || !bot.chatSessionId || this.ctx.state.events.some((event) => event.jobId === job.id && !event.quiet)) return false;
    const chat = this.ctx.deps.sessions.routineState(bot.chatSessionId);
    return chat === 'idle' || chat === 'stopped';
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
    const lock = `${job.id} ${key}`;
    if (this.telling.has(lock) || this.ctx.findJob(job.id)?.stalls?.some((stall) => stall.key === key)) return;
    this.telling.add(lock);
    const at = this.ctx.now();
    void this.jobs.tell({
      botId: job.botId, jobId: job.id, key: stallNews(job.id), title: `${job.id} · ${job.title}`,
      text: `The app noticed this by itself, and says it once. ${seen}\nLook into it with read_job. If the job should go on, message it; one that hangs in a turn has to be stopped first with stop_job. Tell the user only if you need them or if it is really stuck. If it is fine as it is, or they know already, call nothing_to_report.`
    }, this.ctx.jobChange(job.id, (draft) => { draft.stalls = [...draft.stalls ?? [], { key, at }]; }))
      .catch(this.warn(job.id)).finally(() => { this.telling.delete(lock); });
  }
}

/** What a bot has not read yet of a job that stands still. It is outdated once the job goes on or is stopped. */
export const stallNews = (jobId: string): string => `stall:${jobId}`;
