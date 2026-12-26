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

/** Who the bot's current turn answers to; it decides what the bot's tools may do. */
export type TurnOrigin = 'user' | 'schedule' | 'update' | 'checkin';

export class BotWakes {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly delivering = new Set<string>();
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

  pending(botId: string): BotEvent[] { return this.ctx.state.events.filter((event) => event.botId === botId); }

  /** Hands over everything unread, for a turn the user started. */
  async drain(botId: string): Promise<BotEvent[]> {
    const events = this.pending(botId);
    if (events.length) await this.forget(events);
    return events;
  }

  private forget(events: readonly BotEvent[]): Promise<void> {
    const read = new Set(events.map((event) => event.id));
    return this.ctx.update((draft) => { draft.events = draft.events.filter((event) => !read.has(event.id)); });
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
    const state = this.ctx.deps.sessions.routineState(bot.chatSessionId);
    return state === 'idle' || state === 'stopped';
  }

  private async pump(botId: string): Promise<void> {
    const bot = this.ctx.state.bots.find((entry) => entry.id === botId);
    const events = this.pending(botId);
    if (!this.reachable(bot) || !events.some((event) => !event.quiet)) return;
    const titles = [...new Set(events.filter((event) => !event.quiet).map((event) => event.title.replace(/^\S+ · /, '')))];
    await this.deliver(bot, updateText(events, false), 'update', titles.length > 1 ? `${titles[0]} and ${titles.length - 1} more` : titles[0], () => this.forget(events));
  }

  private async deliver(bot: Bot & { chatSessionId: string }, text: string, origin: 'update' | 'checkin', title: string | undefined, sent: () => Promise<void>): Promise<void> {
    this.delivering.add(bot.id);
    const before = this.origins.get(bot.id);
    this.origins.set(bot.id, origin);
    this.silent.delete(bot.id);
    let handedOver = false;
    try {
      await this.ctx.deps.sessions.deliverBot(bot.chatSessionId, text, { name: bot.name, kind: origin, ...(title ? { title } : {}) }, 'now', {
        signal: this.stopping.signal,
        // From here on the bot may have read it, so it is never sent again.
        handOff: () => { handedOver = true; }
      });
    } catch (error) {
      if (!handedOver) {
        // The user wrote first, or the session was not free after all. It stays unread.
        if (this.origins.get(bot.id) === origin && before) this.origins.set(bot.id, before);
        this.ctx.deps.log('debug', `bots: ${bot.id} was not free for an update: ${errorMessage(error)}`);
      } else this.ctx.deps.log('warn', `bots: ${bot.id} update failed: ${errorMessage(error)}`);
    } finally {
      // Marked as read first: a quick turn leaves the bot free again before this is saved.
      try { if (handedOver) await sent(); } finally { this.delivering.delete(bot.id); }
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
    await this.deliver(free, updateText([event], true), 'checkin', 'Check-in', () => remember(now));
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
