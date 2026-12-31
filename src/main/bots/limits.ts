/**
 * What waits when a model's usage limit is reached, and when it goes on. A limit counts for a whole
 * account, so it is kept per account and not per bot or job. No model is asked about any of this.
 */
import { LIMIT_GAP, LIMIT_GIVE_UP, LIMIT_MARGIN, LIMIT_RETRIES, type BotLimit, type BotPause } from '../../shared/bot-limits';
import { isPaused, type Bot, type BotJob } from '../../shared/bots';
import type { HarnessId, ModelRef, SessionMeta } from '../../shared/types';
import type { UsageLimit } from '../../shared/usage-limit';
import { claudeProviderFor } from '../harness/claude-provider';
import type { BotContext } from './context';
import type { BotState } from './store';

/** Something that runs a model: whose limit it uses, and the names its model goes by. */
interface Runner { account: string; models: string }

const between = ([least, most]: readonly [number, number]): number => Math.round(least + Math.random() * (most - least));
const same = (a: Pick<BotPause, 'account' | 'model'>, b: Pick<BotPause, 'account' | 'model'>): boolean => a.account === b.account && a.model === b.model;
const keyOf = ({ account, model = '' }: Pick<BotPause, 'account' | 'model'>): string => `${account} ${model}`;
/** A pause that has been over this long without anything running into it again is really over. One without a known reset may just not have been tried yet. */
const FORGOTTEN_MS = 60 * 60_000;
const UNTRIED_MS = 24 * FORGOTTEN_MS;
/** How long a bot lets its own interrupted jobs go first, so that it hears of them together with the rest. */
const JOBS_FIRST_MS = 60_000;

export class BotLimits {
  /** Counts turns and refusals in the order they come, so a turn that began before a refusal proves nothing about it. */
  private order = 0;
  private readonly turns = new Map<string, number>();
  private readonly refusals = new Map<string, number>();
  /** Accounts that were just refused, until that is saved. */
  private readonly saving = new Map<string, number>();
  /** From when the next thing may go on, for each account that was paused. */
  private readonly slots = new Map<string, number>();
  /** Pauses the window was told are over. */
  private readonly over = new Set<string>();
  private timer?: NodeJS.Timeout;
  private closed = false;
  /** When this could first act on what the last run left. */
  private readonly started: number;

  constructor(
    private readonly ctx: BotContext,
    /** Something that waited may be able to go on. */
    private readonly ready: () => void
  ) {
    this.started = ctx.now();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  // ---- whose limit it is ----------------------------------------------------------------------

  private runner(harness: HarnessId, ...models: (ModelRef | undefined)[]): Runner {
    const [first] = models.filter((model) => model !== undefined);
    const provider = harness === 'claude' ? claudeProviderFor(this.ctx.deps.settings(), first)?.id : first?.provider;
    return { account: `${harness}:${provider ?? ''}`, models: models.map((model) => model?.model ?? '').join(' ').toLowerCase() };
  }

  private ofSession({ config, activeModel }: SessionMeta): Runner {
    return this.runner(config.harness, config.model ?? activeModel ?? this.ctx.deps.settings().defaultModelByHarness[config.harness], activeModel);
  }

  /** Its conversation, or whatever it starts next. */
  private ofBot(bot: Bot): Runner {
    const chat = bot.chatSessionId ? this.ctx.deps.sessions.get(bot.chatSessionId) : undefined;
    return this.runner(bot.harness, bot.model ?? this.ctx.deps.settings().defaultModelByHarness[bot.harness] ?? chat?.activeModel);
  }

  private ofChat(bot: Bot): Runner {
    const chat = bot.chatSessionId ? this.ctx.deps.sessions.get(bot.chatSessionId) : undefined;
    return chat ? this.ofSession(chat) : this.ofBot(bot);
  }

  private ofJob(job: BotJob): Runner {
    const refused = this.ctx.sessionsOf(job).filter(({ id }) => job.paused?.sessions.includes(id));
    // Each can be on a model with a limit of its own, and it goes on as soon as one of them can.
    const meta = refused.find((session) => !this.blocksSession(session)) ?? refused[0] ?? this.ctx.builderOf(job);
    if (meta) return this.ofSession(meta);
    if (job.jobHarness) return this.runner(job.jobHarness, this.ctx.deps.settings().defaultModelByHarness[job.jobHarness]);
    return this.ofBot(this.ctx.bot(job.botId));
  }

  private pausesOf({ account, models }: Runner): BotPause[] {
    return this.ctx.state.pauses.filter((pause) => pause.account === account && (!pause.model || models.includes(pause.model)));
  }

  private isBlocked(runner: Runner): boolean {
    const now = this.ctx.now();
    return this.saving.has(runner.account) || this.pausesOf(runner).some(({ nextAt }) => nextAt === undefined || nextAt > now);
  }

  /** Nothing on that account is sent anywhere by itself right now. */
  blocksSession(meta: SessionMeta): boolean { return this.isBlocked(this.ofSession(meta)); }
  blocksModel(harness: HarnessId, model: ModelRef | undefined): boolean { return this.isBlocked(this.runner(harness, model ?? this.ctx.deps.settings().defaultModelByHarness[harness])); }
  blocksJob(job: BotJob): boolean { return this.isBlocked(this.ofJob(job)); }
  blocksChat(bot: Bot): boolean { return this.isBlocked(this.ofChat(bot)); }

  /** Whether this may go now. What waited on one account goes one after the other, so the first can still find it is too early for the rest. */
  private take(runner: Runner, waited = false): boolean {
    if (this.isBlocked(runner)) return false;
    const now = this.ctx.now();
    const slot = this.slots.get(runner.account);
    if (slot === undefined && !waited && !this.pausesOf(runner).length) return true;
    if (slot !== undefined && slot > now) return false;
    this.slots.set(runner.account, now + between(LIMIT_GAP));
    this.arm();
    return true;
  }

  takeJob(job: BotJob): boolean { return this.take(this.ofJob(job), isPaused(job)); }
  /**
   * A review goes last: after every job that the same limit stopped and that could go on now, and for a while after what
   * the user wrote and a limit cut off. `meta`: its own session, if it was at work when the limit came. It then also lets
   * those go first that its bot has yet to start. Under a stop of everything none of these goes on, so nobody is waited for.
   */
  takeReview(job: BotJob, meta?: SessionMeta): boolean {
    const runner = meta ? this.ofSession(meta) : this.ofJob(job);
    const shares = (other: Runner) => other.account === runner.account && !this.isBlocked(other);
    const isOpen = (bot: Bot | undefined): bot is Bot => !!bot && !bot.archived && !bot.restored;
    if (this.ctx.automation.stopped) return this.take(runner, !!meta);
    if (meta && this.ctx.state.jobs.some((other) => other.botId === job.botId && this.isToStart(other) && shares(this.ofJob(other)))) return false;
    if (this.ctx.state.jobs.some((other) => this.goesOn(other) && isOpen(this.ctx.state.bots.find(({ id }) => id === other.botId)) && shares(this.ofJob(other)))) return false;
    const owed = new Set(this.ctx.state.events.flatMap((event) => (event.owed ? [event.botId] : [])));
    if (this.isJustOver(runner) && this.ctx.state.bots.some((bot) => owed.has(bot.id) && isOpen(bot) && !bot.held && shares(this.ofChat(bot)))) return false;
    return this.take(runner, !!meta);
  }

  private isJustOver(runner: Runner): boolean {
    const now = this.ctx.now();
    return this.pausesOf(runner).some(({ nextAt = now }) => now - Math.max(nextAt, this.started) < JOBS_FIRST_MS);
  }

  takeChat(bot: Bot): boolean {
    const runner = this.ofChat(bot);
    if (this.isJustOver(runner) && this.ctx.state.jobs.some((job) => job.botId === bot.id && this.goesOn(job) && this.ofJob(job).account === runner.account)) return false;
    return this.take(runner);
  }

  // ---- what happens on it ---------------------------------------------------------------------

  began(sessionId: string): void { this.turns.set(sessionId, ++this.order); }

  /** The model answered this session. If its turn began after the refusal, the limit is over, whatever its reset said. */
  worked(meta: SessionMeta): void {
    if (!this.ctx.state.pauses.length) return;
    const runner = this.ofSession(meta);
    const lifted = this.pausesOf(runner).filter((pause) => (this.turns.get(meta.id) ?? 0) > (this.refusals.get(keyOf(pause)) ?? 0));
    if (!lifted.length || this.saving.has(runner.account)) return;
    this.slots.set(runner.account, this.ctx.now() + between(LIMIT_GAP));
    void this.ctx.update((draft) => { draft.pauses = draft.pauses.filter((pause) => !lifted.some((gone) => same(gone, pause))); })
      .then(() => this.arm(), this.warn('limit'));
  }

  /** A session was refused at a usage limit. `at`: when. `also` is saved in the same step. */
  async hit(meta: SessionMeta, limit: UsageLimit, also: (draft: BotState) => void, at = this.ctx.now()): Promise<void> {
    const runner = this.ofSession(meta);
    // A limit on a model this session doesn't seem to use would let it go on at once, over and over.
    const model = limit.model && runner.models.includes(limit.model) ? limit.model : undefined;
    const key = keyOf({ account: runner.account, ...(model ? { model } : {}) });
    const fresh = (this.turns.get(meta.id) ?? 0) > (this.refusals.get(key) ?? 0);
    this.refusals.set(key, ++this.order);
    this.saving.set(runner.account, (this.saving.get(runner.account) ?? 0) + 1);
    try {
      await this.ctx.update((draft) => {
        const before = draft.pauses.find((pause) => same(pause, { account: runner.account, ...(model ? { model } : {}) }));
        const next = this.paused(before, limit, at, fresh);
        draft.pauses = [...draft.pauses.filter((pause) => pause !== before), { account: runner.account, ...(model ? { model } : {}), ...next }];
        also(draft);
      });
    } finally {
      const left = (this.saving.get(runner.account) ?? 1) - 1;
      if (left) this.saving.set(runner.account, left);
      else this.saving.delete(runner.account);
      this.arm();
    }
  }

  /** `fresh`: tried since the last refusal, so what this one says counts more. */
  private paused(before: BotPause | undefined, { resetsAt, credits }: UsageLimit, at: number, fresh: boolean): Omit<BotPause, 'account' | 'model'> {
    // Refused after its reset had passed, so this is another one.
    const since = before && (before.resetsAt === undefined || before.resetsAt > at) ? before.since : at;
    const known = before?.resetsAt !== undefined && before.resetsAt > at ? before.resetsAt : undefined;
    // A reset that was over before the refusal says nothing about when this one ends.
    const stated = resetsAt !== undefined && resetsAt > at ? resetsAt : undefined;
    const reset = stated === undefined ? known : fresh ? stated : Math.max(stated, known ?? 0);
    if (reset !== undefined) return { since, at, resetsAt: reset, nextAt: reset + between(LIMIT_MARGIN), tries: 0 };
    // The user can try in between. That is no reason to wait longer than was planned.
    if (before?.resetsAt === undefined && before?.nextAt !== undefined && before.nextAt > at) return { since, at, nextAt: before.nextAt, tries: before.tries, ...(credits ? { credits } : {}) };
    const tries = !before || before.resetsAt !== undefined ? 0 : fresh ? before.tries + 1 : before.tries;
    const wait = LIMIT_RETRIES[Math.min(tries, LIMIT_RETRIES.length - 1)] ?? 0;
    return { since, at, tries, ...(credits ? { credits } : {}), ...(at - since < LIMIT_GIVE_UP ? { nextAt: at + wait + between(LIMIT_GAP) } : {}) };
  }

  /** The user wants this account tried now. What waits there still goes one at a time. */
  tryNow(bot: Bot): Promise<void> { return this.tryRunner(this.ofChat(bot)); }
  trySession(meta: SessionMeta): Promise<void> { return this.tryRunner(this.ofSession(meta)); }

  private async tryRunner(runner: Runner): Promise<void> {
    const mine = this.pausesOf(runner);
    this.slots.set(runner.account, this.ctx.now());
    if (mine.length) await this.ctx.update((draft) => {
      for (const pause of draft.pauses) if (mine.some((entry) => same(entry, pause))) { pause.nextAt = this.ctx.now(); delete pause.resetsAt; }
    });
    this.arm();
    this.ready();
  }

  // ---- waiting --------------------------------------------------------------------------------

  private warn(what: string) {
    return (error: unknown) => this.ctx.deps.log('warn', `bots: ${what}: ${error instanceof Error ? error.message : String(error)}`);
  }

  /** A usage limit stopped it, and it needs nobody to go on. */
  private goesOn(job: BotJob): boolean { return isPaused(job) && !job.paused?.off && !job.attention; }

  /** Nothing but a place or a limit keeps it from its first turn. */
  private isToStart(job: BotJob): boolean { return !job.ended && !job.sessionIds.length && !job.attention && !job.stopped && (!job.after || !!this.ctx.findJob(job.after)?.ended); }

  private isWaiting(): boolean {
    return !!this.ctx.state.pauses.length || !!this.slots.size || this.ctx.state.jobs.some((job) => this.goesOn(job));
  }

  /**
   * Looks at the clock on the wall again and again instead of setting one long timer: that stands still while
   * the PC sleeps, and this finds a reset that passed meanwhile within seconds of waking up.
   */
  arm(): void {
    if (this.closed || this.timer || !this.isWaiting()) return;
    this.timer = setTimeout(() => {
      delete this.timer;
      this.look();
      this.arm();
    }, this.ctx.waits.limitMs);
    this.timer.unref?.();
  }

  private look(): void {
    const now = this.ctx.now();
    const due = this.ctx.state.pauses.filter(({ nextAt }) => nextAt !== undefined && nextAt <= now);
    const fresh = due.filter((pause) => !this.over.has(`${keyOf(pause)} ${pause.nextAt}`));
    for (const pause of fresh) this.over.add(`${keyOf(pause)} ${pause.nextAt}`);
    if (fresh.length) this.ctx.deps.changed();
    const old = due.filter(({ nextAt = now, resetsAt }) => now - nextAt > (resetsAt === undefined ? UNTRIED_MS : FORGOTTEN_MS));
    if (old.length) void this.ctx.update((draft) => { draft.pauses = draft.pauses.filter((pause) => !old.some((gone) => same(gone, pause) && gone.nextAt === pause.nextAt)); }).catch(this.warn('limit'));
    this.ready();
    // Whatever still waits took another place in line just now.
    for (const [account, slot] of this.slots) if (now - slot > 4 * LIMIT_GAP[1] && !this.ctx.state.pauses.some((pause) => pause.account === account)) this.slots.delete(account);
  }

  // ---- showing --------------------------------------------------------------------------------

  private viewOf(runner: Runner, off: boolean | undefined): BotLimit | undefined {
    const pauses = this.pausesOf(runner);
    // Of an account and one of its models, whichever lasts longer.
    const [last] = pauses.sort((a, b) => (b.nextAt ?? Infinity) - (a.nextAt ?? Infinity));
    if (!last && !off) return undefined;
    const { resetsAt, nextAt, credits } = last ?? {};
    return {
      ...(resetsAt !== undefined ? { resetsAt } : nextAt !== undefined ? { triesAt: nextAt } : {}),
      ...(last && resetsAt === undefined && (credits || nextAt === undefined) ? { needsYou: credits ? 'credits' as const : 'lasting' as const } : {}),
      ...(off ? { off } : {})
    };
  }

  /** The job as the window and its bot see it: with what it waits for, if that is a limit. */
  shown(job: BotJob): BotJob {
    // One that waits for another job, or has started, isn't kept waiting by the limit.
    const queued = !job.sessionIds.length && (!job.after || !!this.ctx.findJob(job.after)?.ended);
    if (job.ended || !job.paused && !(queued && this.blocksJob(job))) return job;
    return { ...job, limit: this.viewOf(this.ofJob(job), job.paused?.off) ?? {} };
  }

  /** What a reviewer that was cut off waits for. */
  shownSession(meta: SessionMeta): BotLimit { return this.viewOf(this.ofSession(meta), undefined) ?? {}; }

  shownBot(bot: Bot): Bot {
    if (bot.archived || !bot.held && !this.blocksChat(bot)) return bot;
    const limit = this.viewOf(this.ofChat(bot), bot.held);
    return limit ? { ...bot, limit } : bot;
  }
}
