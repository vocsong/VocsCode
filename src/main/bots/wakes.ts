/** Decides when a bot hears about something: batched, once, when it is idle, and only if its level allows. */
import path from 'node:path';
import { botProjects, jobStatus, type Bot } from '../../shared/bots';
import { gitRoot } from '../git/exec';
import { errorMessage } from '../util/async';
import { newId, type BotContext, type NewEvent } from './context';
import { updateText } from './prompts';
import type { BotEvent } from './store';
import { listWorktrees, worktreeKey } from './worktrees';

const HOUR_MS = 60 * 60 * 1000;
/** Being away this long makes coming back a moment worth checking in on. */
export const AWAY_MS = 30 * 60 * 1000;
export const CHECK_IN_EVERY_MS = 4 * HOUR_MS;
const WAITING_MS = 24 * HOUR_MS;
/** After a bot could not be reached, how long until the next try, in units of `retryMs`. After the last it waits for the user. */
const RETRY_STEPS = [1, 5, 15];

/** Who the bot's current turn answers to; it decides what the bot's tools may do. */
export type TurnOrigin = 'user' | 'schedule' | 'update' | 'checkin';

export class BotWakes {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly delivering = new Set<string>();
  /**
   * What a bot's current turn was given, and what to save once that turn went well. The events stay
   * saved as unread until then, so a failed turn or a closed app loses nothing.
   */
  private readonly handed = new Map<string, { events: Set<string>; done: (() => Promise<void>)[] }>();
  /** Events whose turn went well, until they are gone from the saved state. */
  private readonly heard = new Set<string>();
  /** How many times in a row a bot could not answer. */
  private readonly trouble = new Map<string, number>();
  private readonly origins = new Map<string, TurnOrigin>();
  private readonly silent = new Set<string>();
  private readonly checking = new Set<string>();
  private readonly stopping = new AbortController();
  private focused = false;
  private awaySince: number;

  constructor(private readonly ctx: BotContext) {
    this.awaySince = ctx.now();
  }

  close(): void {
    this.stopping.abort();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  // ---- whose turn it is -----------------------------------------------------------------------

  /** Unknown after a restart, so it starts with the least a turn may do short of a check-in. */
  origin(botId: string): TurnOrigin { return this.origins.get(botId) ?? 'update'; }

  userWrote(botId: string): void {
    this.origins.set(botId, 'user');
    this.silent.delete(botId);
    this.trouble.delete(botId);
  }

  routineFired(botId: string, routineId: string): void {
    this.origins.set(botId, this.ctx.state.schedules.includes(routineId) ? 'schedule' : 'update');
    this.silent.delete(botId);
  }

  /** The bot found nothing the user needs to hear; a turn that answers them is never silent. */
  staySilent(botId: string): boolean {
    if (this.origin(botId) === 'user') return false;
    this.silent.add(botId);
    return true;
  }

  isSilent(botId: string): boolean { return this.silent.has(botId); }

  // ---- telling --------------------------------------------------------------------------------

  async tell(event: NewEvent): Promise<void> {
    const saved: BotEvent = { ...event, id: newId('ev'), at: this.ctx.now() };
    await this.ctx.update((draft) => {
      if (!draft.bots.some((bot) => bot.id === event.botId)) return;
      draft.events = [...draft.events.filter((old) => old.botId !== event.botId || old.key !== event.key), saved];
    });
    this.schedule(event.botId);
    // A bot that is switched off says nothing, so its jobs speak for themselves.
    const bot = this.ctx.state.bots.find((entry) => entry.id === event.botId);
    if (bot?.proactivity === 'off' && bot.chatSessionId && event.jobId && !event.quiet) {
      this.ctx.deps.notify(bot.chatSessionId, bot.name, `${this.ctx.findJob(event.jobId)?.title ?? 'A job'} has an update`, 'turnCompleted');
    }
  }

  pending(botId: string): BotEvent[] {
    const reading = this.handed.get(botId)?.events;
    return this.ctx.state.events.filter((event) => event.botId === botId && !reading?.has(event.id) && !this.heard.has(event.id));
  }

  /** Hands over everything unread, for a turn the user started. */
  drain(botId: string): BotEvent[] {
    const events = this.pending(botId);
    this.hand(botId, events);
    return events;
  }

  private hand(botId: string, events: readonly BotEvent[], done?: () => Promise<void>): void {
    const turn = this.handed.get(botId) ?? { events: new Set(), done: [] };
    for (const event of events) turn.events.add(event.id);
    if (done) turn.done.push(done);
    this.handed.set(botId, turn);
  }

  /** The message never reached the bot, so what came with it is unread again. */
  undelivered(botId: string): void { this.handed.delete(botId); }

  /** A turn that failed is told again later; one that finished, or that the user stopped, has been heard. */
  async turnEnded(botId: string, failed: boolean): Promise<void> {
    // The app is closing and cut the turn off; the next start tells it again.
    if (this.stopping.signal.aborted) return;
    const turn = this.handed.get(botId);
    // At once: the next turn may already be on its way with news of its own.
    this.handed.delete(botId);
    if (failed) {
      if (turn) this.retryLater(botId);
      return;
    }
    this.trouble.delete(botId);
    if (!turn) return;
    for (const id of turn.events) this.heard.add(id);
    if (turn.events.size) await this.ctx.update((draft) => { draft.events = draft.events.filter((event) => !turn.events.has(event.id)); });
    for (const id of turn.events) this.heard.delete(id);
    for (const done of turn.done) await done();
  }

  /** A signed-out harness or an overloaded model rarely recovers at once, and every try starts a process. */
  private retryLater(botId: string): void {
    const times = (this.trouble.get(botId) ?? 0) + 1;
    this.trouble.set(botId, times);
    clearTimeout(this.timers.get(botId));
    this.timers.delete(botId);
    const step = RETRY_STEPS[times - 1];
    if (step) this.schedule(botId, step * this.ctx.waits.retryMs);
  }

  /** Waits a moment so updates that belong together arrive together. */
  schedule(botId: string, wait = this.ctx.waits.batchMs): void {
    if (this.stopping.signal.aborted || this.timers.has(botId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(botId);
      void this.pump(botId).catch((error: unknown) => this.ctx.deps.log('warn', `bots: ${botId} update: ${errorMessage(error)}`));
    }, wait);
    timer.unref?.();
    this.timers.set(botId, timer);
  }

  /** Called whenever sessions change, so a bot hears as soon as its conversation is free. */
  retryAll(): void {
    for (const botId of new Set(this.ctx.state.events.filter((event) => !event.quiet).map((event) => event.botId))) this.schedule(botId);
  }

  private reachable(bot: Bot | undefined): bot is Bot & { chatSessionId: string } {
    if (!bot || bot.archived || bot.proactivity === 'off' || !bot.chatSessionId || this.delivering.has(bot.id)) return false;
    if ((this.trouble.get(bot.id) ?? 0) > RETRY_STEPS.length) return false;
    const state = this.ctx.deps.sessions.routineState(bot.chatSessionId);
    return state === 'idle' || state === 'stopped';
  }

  private async pump(botId: string): Promise<void> {
    const bot = this.ctx.state.bots.find((entry) => entry.id === botId);
    const events = this.pending(botId);
    if (!this.reachable(bot) || !events.some((event) => !event.quiet)) return;
    const titles = [...new Set(events.filter((event) => !event.quiet).map((event) => event.title.replace(/^\S+ · /, '')))];
    await this.deliver(bot, updateText(events, false), 'update', titles.length > 1 ? `${titles[0]} and ${titles.length - 1} more` : titles[0], () => this.hand(bot.id, events));
  }

  private async deliver(bot: Bot & { chatSessionId: string }, text: string, origin: 'update' | 'checkin', title: string | undefined, hand: () => void): Promise<void> {
    this.delivering.add(bot.id);
    const before = this.origins.get(bot.id);
    this.origins.set(bot.id, origin);
    this.silent.delete(bot.id);
    let handedOver = false;
    try {
      await this.ctx.deps.sessions.deliverBot(bot.chatSessionId, text, { name: bot.name, kind: origin, ...(title ? { title } : {}) }, 'now', {
        signal: this.stopping.signal,
        // From here on it belongs to the bot's turn, whose end says whether it was heard.
        handOff: () => { handedOver = true; hand(); }
      });
    } catch (error) {
      if (handedOver) await this.turnEnded(bot.id, true);
      else {
        if (this.origins.get(bot.id) === origin && before) this.origins.set(bot.id, before);
        const state = this.ctx.deps.sessions.routineState(bot.chatSessionId);
        // Someone got there first: it hears when that turn ends. Otherwise its harness could not start.
        if (state === 'idle' || state === 'stopped') this.retryLater(bot.id);
      }
      this.ctx.deps.log('warn', `bots: ${bot.id} did not get an update: ${errorMessage(error)}`);
    } finally {
      this.delivering.delete(bot.id);
      // Something may have come in meanwhile, and a quick turn may be over already.
      if (this.pending(bot.id).some((event) => !event.quiet)) this.schedule(bot.id);
    }
  }

  // ---- checking in ----------------------------------------------------------------------------

  /** The window came to the front, or went behind something. */
  windowFocused(focused: boolean): void {
    if (focused === this.focused) return;
    this.focused = focused;
    if (!focused) this.awaySince = this.ctx.now();
    else if (this.ctx.now() - this.awaySince >= AWAY_MS) for (const bot of this.ctx.state.bots) this.checkInSoon(bot.id);
  }

  checkInSoon(botId: string): void {
    void this.checkIn(botId).catch((error: unknown) => this.ctx.deps.log('warn', `bots: ${botId} check-in: ${errorMessage(error)}`));
  }

  /** Looks at facts without a model first; the bot is woken only for something it has not seen. */
  async checkIn(botId: string): Promise<'told' | 'nothing' | 'skipped'> {
    if (this.checking.has(botId)) return 'skipped';
    this.checking.add(botId);
    try { return await this.look(botId); } finally { this.checking.delete(botId); }
  }

  private async look(botId: string): Promise<'told' | 'nothing' | 'skipped'> {
    const bot = this.ctx.state.bots.find((entry) => entry.id === botId);
    const last = this.ctx.state.checkIns[botId];
    const now = this.ctx.now();
    const hour = new Date(now).getHours();
    if (bot?.proactivity !== 'suggest' || hour < bot.hours.from || hour >= bot.hours.to || last && now - last.at < CHECK_IN_EVERY_MS) return 'skipped';
    if (!this.reachable(bot) || this.pending(botId).some((event) => !event.quiet)) return 'skipped';
    const facts = await this.facts(bot);
    const seen = new Set(last?.seen);
    // The first look only learns which issues exist; a backlog isn't news.
    const fresh = facts.filter((fact) => !seen.has(fact.key) && (last || !fact.key.startsWith('issue:')));
    // Remember what is still true, so something that comes back later counts as new.
    const remember = (at: number) => this.ctx.update((draft) => { draft.checkIns[botId] = { at, seen: facts.map((fact) => fact.key) }; });
    if (!fresh.length) {
      if (!last || facts.length !== seen.size || facts.some((fact) => !seen.has(fact.key))) await remember(last?.at ?? 0);
      return 'nothing';
    }
    const free = this.ctx.state.bots.find((entry) => entry.id === botId);
    if (!this.reachable(free)) return 'skipped';
    const event: BotEvent = { id: '', botId, key: 'checkin', title: 'New since your last check-in', text: fresh.map((fact) => `- ${fact.text}`).join('\n'), at: now };
    await this.deliver(free, updateText([event], true), 'checkin', 'Check-in', () => this.hand(botId, [], () => remember(now)));
    return 'told';
  }

  private async facts(bot: Bot): Promise<{ key: string; text: string }[]> {
    const { state, deps } = this.ctx;
    const facts: { key: string; text: string }[] = [];
    const now = this.ctx.now();
    const mine = state.jobs.filter((job) => job.botId === bot.id);
    for (const job of mine) {
      const since = job.attention?.at ?? job.mergeRequest?.at;
      if (since && now - since > WAITING_MS && jobStatus(job, this.ctx.sessionsOf(job)) === 'needs-you') facts.push({ key: `waiting:${job.id}`, text: `${job.id} "${job.title}" has waited for the user for more than a day.` });
    }
    const tracked = new Set(state.jobs.flatMap((job) => job.pr?.url ?? []));
    for (const root of botProjects(bot, deps.settings().folders).slice(0, 5)) {
      const name = path.basename(root);
      const [prs, issues, worktrees] = await Promise.all([deps.github.pullRequests(root), deps.github.issues(root), this.spareWorktrees(root)]);
      for (const pr of prs.prs) {
        if (pr.state === 'OPEN' && !pr.isDraft && !tracked.has(pr.url) && now - (pr.updatedAt ?? now) > WAITING_MS) facts.push({ key: `pr:${pr.url}`, text: `${name}: pull request ${pr.number} "${pr.title}" has been open without activity for over a day. ${pr.url}` });
      }
      for (const issue of issues.issues) if (issue.state === 'OPEN') facts.push({ key: `issue:${issue.url}`, text: `${name}: issue ${issue.number} "${issue.title}" is open. ${issue.url}` });
      // In steps, so every new worktree isn't news.
      if (worktrees >= 5) facts.push({ key: `leftovers:${root}:${Math.floor(worktrees / 5)}`, text: `${name}: ${worktrees} worktrees belong to no session or job. The user can review them under Leftovers in your panel.` });
    }
    return facts.slice(0, 200);
  }

  private async spareWorktrees(projectRoot: string): Promise<number> {
    const root = await gitRoot(projectRoot);
    const entries = root ? await listWorktrees(root) : null;
    if (!entries) return 0;
    const used = new Set([
      ...this.ctx.deps.sessions.list().filter((meta) => !meta.archived).map((meta) => worktreeKey(meta.cwd)),
      ...this.ctx.state.jobs.filter((job) => !job.ended).flatMap((job) => [job.worktree, ...job.extras].flatMap((place) => place ? [worktreeKey(place.path)] : []))
    ]);
    return entries.filter((entry) => !used.has(worktreeKey(entry.path))).length;
  }
}
