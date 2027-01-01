/** Decides when a bot hears about something: batched, once, when it is idle, and only if its level allows. */
import path from 'node:path';
import { BOT_LIMITS, botProjects, jobStatus, userTurnsOnly, type Bot } from '../../shared/bots';
import { gitRoot } from '../git/exec';
import { errorMessage } from '../util/async';
import { newId, type BotContext, type NewEvent } from './context';
import type { BotLimits } from './limits';
import { answerText, shorten, updateText } from './prompts';
import type { BotEvent, BotState } from './store';
import { listWorktrees, worktreeKey } from './worktrees';

const HOUR_MS = 60 * 60 * 1000;
/** Being away this long makes coming back a moment worth checking in on. */
export const AWAY_MS = 30 * 60 * 1000;
export const CHECK_IN_EVERY_MS = 4 * HOUR_MS;
const WAITING_MS = 24 * HOUR_MS;
/** After a bot could not be reached, how long until the next try, in units of `retryMs`. After the last it waits for the user. */
const RETRY_STEPS = [1, 5, 15];

/** Who the bot's current turn answers to; it decides what the bot's tools may do. `answer`: the user answered a card, and that alone. */
export type TurnOrigin = 'user' | 'answer' | 'schedule' | 'update' | 'checkin';

/** What one message carried. It stays saved as unread until the turn it started has ended. */
interface Handed {
  /** The transcript item it went out with. */
  item: string;
  events: ReadonlySet<string>;
  /** Saved once that turn went well. */
  done?: () => Promise<void>;
}

export class BotWakes {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly delivering = new Set<string>();
  private readonly handed = new Map<string, Handed[]>();
  /** Events whose turn went well, until they are gone from the saved state. */
  private readonly heard = new Set<string>();
  /** Events whose turn did not end well, until that is saved with them. They can be told again before that. */
  private readonly again = new Set<string>();
  /** The last turn each conversation finished. */
  private readonly lastTurn = new Map<string, string>();
  /** How many times in a row a bot could not answer. */
  private readonly trouble = new Map<string, number>();
  /** When the user last wrote or answered, by bot. */
  private readonly wordAt = new Map<string, number>();
  private readonly origins = new Map<string, TurnOrigin>();
  /** The user's message each bot's turn answers. */
  private readonly answers = new Map<string, string>();
  /** The message from the user or a routine each bot's turn is about. */
  private readonly subjects = new Map<string, string>();
  /** The questions whose answers each bot's turn is about. */
  private readonly decided = new Map<string, readonly string[]>();
  private readonly silent = new Set<string>();
  private readonly checking = new Set<string>();
  /** Bots to look in on once they have dealt with the news they are getting now. */
  private readonly afterNews = new Set<string>();
  private readonly stopping = new AbortController();
  private focused = false;
  private awaySince: number;

  constructor(
    private readonly ctx: BotContext,
    private readonly limits: BotLimits,
    /** Not to be told yet. */
    private readonly holdsBack: (event: BotEvent) => boolean
  ) {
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

  /** The user's message this turn answers, by its transcript item. */
  answering(botId: string): string | undefined { return this.origin(botId) === 'user' ? this.answers.get(botId) : undefined; }

  /** Whether the user's word that this turn goes by is older than their stop of everything. */
  isOutdated(botId: string, stoppedAt: number): boolean { return !['user', 'answer'].includes(this.origin(botId)) || (this.wordAt.get(botId) ?? 0) < stoppedAt; }

  /** The questions the user answered with this turn, and nothing in any other. */
  answered(botId: string): readonly string[] { return this.origin(botId) === 'answer' ? this.decided.get(botId) ?? [] : []; }

  /** Whether the turn that is ending was given news of this kind. */
  wasTold(botId: string, key: string): boolean {
    const given = new Set(this.handed.get(botId)?.flatMap((batch) => [...batch.events]));
    return this.ctx.state.events.some((event) => given.has(event.id) && event.key === key);
  }

  /** The user did something with this bot, so it is worth trying again, and now. */
  userActed(botId: string): void {
    this.trouble.delete(botId);
    clearTimeout(this.timers.get(botId));
    this.timers.delete(botId);
    this.schedule(botId);
  }

  /** The user's message is about to go out. Returns the unread updates to put in front of it. */
  userTurn(botId: string, item: string, withNews: boolean): BotEvent[] {
    const events = withNews ? this.pending(botId) : [];
    this.hand(botId, { item, events: new Set(events.map((event) => event.id)) });
    return events;
  }

  /** It is with the bot now, and only from here on does the bot answer the user. */
  delivered(botId: string, item: string): void {
    this.wordAt.set(botId, this.ctx.now());
    this.origins.set(botId, 'user');
    this.answers.set(botId, item);
    this.subjects.set(botId, item);
    this.silent.delete(botId);
    this.trouble.delete(botId);
  }

  routineFired(botId: string, routineId: string, item: string): void {
    this.subjects.set(botId, item);
    this.origins.set(botId, this.ctx.state.schedules.includes(routineId) ? 'schedule' : 'update');
    this.silent.delete(botId);
  }

  /** The bot found nothing the user needs to hear; a turn that answers them is never silent. */
  staySilent(botId: string): boolean {
    if (this.origin(botId) === 'user' || this.origin(botId) === 'answer') return false;
    this.silent.add(botId);
    return true;
  }

  isSilent(botId: string): boolean { return this.silent.has(botId); }

  // ---- telling --------------------------------------------------------------------------------

  /** Saves news for a bot, together with whatever it is news of, so neither is ever saved without the other. */
  async tell(news: NewEvent | readonly NewEvent[], change?: (draft: BotState) => void): Promise<void> {
    const events = [news].flat().map((event): BotEvent => ({ ...event, id: newId('ev'), at: this.ctx.now() }));
    await this.ctx.update((draft) => {
      change?.(draft);
      for (const event of events) {
        if (draft.bots.some((bot) => bot.id === event.botId)) draft.events = [...draft.events.filter((old) => old.botId !== event.botId || old.key !== event.key), event];
      }
    });
    for (const event of events) {
      this.schedule(event.botId);
      // A bot that is switched off, or that the app may not prompt, says nothing, so its jobs speak for themselves.
      const bot = this.ctx.state.bots.find((entry) => entry.id === event.botId);
      if (bot && (bot.proactivity === 'off' || userTurnsOnly(bot)) && bot.chatSessionId && event.jobId && !event.quiet && !this.holdsBack(event)) {
        const next = userTurnsOnly(bot) ? '. Write to the bot to carry on.' : '';
        this.ctx.deps.notify(bot.chatSessionId, bot.name, `${this.ctx.findJob(event.jobId)?.title ?? 'A job'} has an update${next}`, 'turnCompleted');
      }
    }
  }

  /** What the bot has not been given yet. */
  pending(botId: string): BotEvent[] {
    const given = new Set(this.handed.get(botId)?.flatMap((batch) => [...batch.events]));
    return this.ctx.state.events.filter((event) => event.botId === botId && !given.has(event.id) && !this.heard.has(event.id) && !this.holdsBack(event))
      .map((event) => this.again.has(event.id) ? { ...event, again: true } : event);
  }

  private hasNews(botId: string): boolean { return this.pending(botId).some((event) => !event.quiet); }

  /** Saved too, so after a crash the transcript can say whether the turn that got these ever finished. */
  private hand(botId: string, batch: Handed): void {
    this.handed.set(botId, [...this.handed.get(botId) ?? [], batch]);
    if (!batch.events.size) return;
    const after = this.lastTurn.get(botId);
    const given = { item: batch.item, ...(after ? { after } : {}) };
    void this.ctx.update((draft) => { for (const event of draft.events) if (batch.events.has(event.id)) event.given = given; })
      .catch((error: unknown) => this.ctx.deps.log('warn', `bots: ${botId} update: ${errorMessage(error)}`));
  }

  /** The message never reached the bot, so what came with it is unread again. */
  undelivered(botId: string, item: string): void {
    this.handed.set(botId, (this.handed.get(botId) ?? []).filter((batch) => batch.item !== item));
  }

  /**
   * A turn that failed is told again later; one that finished, or that the user stopped, has been heard. `limited`: a
   * usage limit refused it, so what it was about stays unread until that is over, and says nothing about the bot itself.
   */
  async turnEnded(botId: string, status: 'completed' | 'failed' | 'interrupted', turnId?: string, limited = false): Promise<void> {
    if (turnId) this.lastTurn.set(botId, turnId);
    // The app is closing and cut the turn off; the next start tells it again.
    if (this.stopping.signal.aborted) return;
    const over = this.handed.get(botId) ?? [];
    this.handed.delete(botId);
    const subject = this.subjects.get(botId);
    this.subjects.delete(botId);
    // What an answer allows ends with its turn.
    if (this.origins.get(botId) === 'answer') this.forgetAnswer(botId);
    if (limited) {
      await Promise.all([this.unread(over), subject ? this.owe(botId, subject) : undefined]);
      return;
    }
    if (status === 'failed') {
      if (over.some((batch) => batch.events.size || batch.done)) this.retryLater(botId);
      await this.unread(over);
      return;
    }
    this.trouble.delete(botId);
    const read = new Set(over.flatMap((batch) => [...batch.events]));
    for (const id of read) this.heard.add(id);
    if (read.size) await this.ctx.update((draft) => { draft.events = draft.events.filter((event) => !read.has(event.id)); });
    for (const id of read) this.heard.delete(id);
    for (const batch of over) await batch.done?.();
  }

  private forgetAnswer(botId: string): void {
    this.origins.delete(botId);
    this.decided.delete(botId);
  }

  /** The turn these went out with did not end well. No later turn can say that they were heard. */
  private async unread(over: readonly Handed[]): Promise<void> {
    const ids = new Set(over.flatMap((batch) => [...batch.events]));
    if (!ids.size) return;
    for (const id of ids) this.again.add(id);
    await this.ctx.update((draft) => { for (const event of draft.events) if (ids.has(event.id)) { delete event.given; event.again = true; } });
    for (const id of ids) this.again.delete(id);
  }

  /** The bot could not deal with something the user or a routine wrote, so it gets that once the usage limit is over. */
  private async owe(botId: string, subject: string): Promise<void> {
    const { chatSessionId } = this.ctx.bot(botId);
    const item = chatSessionId ? (await this.ctx.deps.sessions.transcript(chatSessionId)).findLast(({ id }) => id === subject) : undefined;
    if (item?.kind !== 'user') return;
    const text = shorten(item.text, BOT_LIMITS.brief) || '(something without words)';
    if (item.routine) await this.oweRoutine(botId, item.routine, text);
    else await this.tell({ botId, key: `limited:${subject}`, owed: true, title: 'A message from the user', text: `The user wrote this to you, and the model’s usage limit cut your turn off:\n${text}\nAnswer it now. You may have started on it already, so check first and repeat nothing. If it asks for something only the user can allow, check with them first.` });
  }

  /** However often a routine comes due meanwhile, its bot does it once. */
  async oweRoutine(botId: string, { id, name }: { id: string; name: string }, text: string, why = 'the model’s usage limit was reached'): Promise<void> {
    await this.tell({ botId, key: `routine:${id}`, owed: true, title: `Routine “${name}”`, text: `This came due while ${why}:\n${text}\nDo it now, unless it is too late to be of use. You may have started on it already. Starting new work needs the user’s word.` });
  }

  /** After a restart: what a finished turn was given has been heard, and everything else is unread again. */
  async reconcile(): Promise<void> {
    const given = this.ctx.state.events.filter((event) => event.given);
    if (!given.length) return;
    const heard = new Set<string>();
    for (const bot of this.ctx.state.bots) {
      const own = given.filter((event) => event.botId === bot.id);
      if (!own.length || !bot.chatSessionId || !this.ctx.deps.sessions.get(bot.chatSessionId)) continue;
      const items = await this.ctx.deps.sessions.transcript(bot.chatSessionId);
      for (const event of own) {
        // A message that waited stands in the transcript before the end of the turn it waited for.
        const from = Math.max(...[event.given?.item, event.given?.after].map((id) => items.findIndex((item) => item.id === id)));
        const turn = from < 0 ? undefined : items.slice(from + 1).find((item) => item.kind === 'turn');
        if (turn?.kind === 'turn' && turn.status === 'completed') heard.add(event.id);
      }
    }
    await this.ctx.update((draft) => {
      draft.events = draft.events.filter((event) => !heard.has(event.id));
      for (const event of draft.events) if (event.given) { delete event.given; event.again = true; }
    });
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
    for (const botId of new Set([...this.ctx.state.events.filter((event) => !event.quiet).map((event) => event.botId), ...this.afterNews])) this.schedule(botId);
  }

  /** Nothing reaches it until the user writes. */
  isDeaf(botId: string): boolean {
    const bot = this.ctx.state.bots.find((entry) => entry.id === botId);
    return this.ctx.automation.stopped || !!bot && (bot.proactivity === 'off' || userTurnsOnly(bot)) || !!bot?.held || !!bot?.restored || (this.trouble.get(botId) ?? 0) > RETRY_STEPS.length;
  }

  private reachable(bot: Bot | undefined): bot is Bot & { chatSessionId: string } {
    if (!bot || bot.archived || bot.held || bot.restored || !bot.chatSessionId || this.delivering.has(bot.id) || this.limits.blocksChat(bot)) return false;
    if (this.ctx.automation.stopped && !this.pending(bot.id).some((event) => event.answers)) return false;
    if (bot.proactivity === 'off' && !this.pending(bot.id).some((event) => event.owed)) return false;
    if ((this.trouble.get(bot.id) ?? 0) > RETRY_STEPS.length) return false;
    const state = this.ctx.deps.sessions.routineState(bot.chatSessionId);
    return state === 'idle' || state === 'stopped';
  }

  private async pump(botId: string): Promise<void> {
    const bot = this.ctx.state.bots.find((entry) => entry.id === botId);
    if (!this.reachable(bot)) {
      // It is over in a moment what keeps it from hearing, such as a failed start being cleared away, and nobody says when.
      if (bot?.chatSessionId && this.hasNews(botId) && this.ctx.deps.sessions.isPassing(bot.chatSessionId)) this.schedule(botId, this.ctx.waits.pauseMs);
      return;
    }
    if (!this.hasNews(botId)) {
      if (this.afterNews.delete(botId)) this.checkInSoon(botId);
      return;
    }
    // What waited for a usage limit goes one after the other, and is looked at again until it is its turn.
    if (!this.limits.takeChat(bot)) return;
    const pending = this.pending(botId);
    // An answer goes alone: that turn is the user's word, and nothing a job or a pull request says may come with it.
    const answers = pending.filter((event) => event.answers);
    if (answers.length) {
      await this.deliver(bot, answerText(answers), 'answer', 'Your answer', { events: new Set(answers.map((event) => event.id)) }, answers.flatMap((event) => event.answers ?? []));
      return;
    }
    const events = pending;
    const titles = [...new Set(events.filter((event) => !event.quiet).map((event) => event.title.replace(/^\S+ · /, '')))];
    await this.deliver(bot, updateText(events, false), 'update', titles.length > 1 ? `${titles[0]} and ${titles.length - 1} more` : titles[0], { events: new Set(events.map((event) => event.id)) });
  }

  private async deliver(bot: Bot & { chatSessionId: string }, text: string, origin: 'answer' | 'update' | 'checkin', title: string | undefined, batch: Omit<Handed, 'item'>, decided: readonly string[] = []): Promise<void> {
    this.delivering.add(bot.id);
    const before = this.origins.get(bot.id);
    const decidedBefore = this.decided.get(bot.id);
    this.origins.set(bot.id, origin);
    if (origin === 'answer') this.wordAt.set(bot.id, this.ctx.now());
    this.decided.set(bot.id, decided);
    this.silent.delete(bot.id);
    let handedOver = false;
    try {
      await this.ctx.deps.sessions.deliverBot(bot.chatSessionId, text, { name: bot.name, kind: origin === 'checkin' ? origin : 'update', ...(title ? { title } : {}) }, 'now', {
        signal: this.stopping.signal,
        // From here on it belongs to the bot's turn, whose end says whether it was heard.
        handOff: (item) => { handedOver = true; this.hand(bot.id, { ...batch, item }); }
      });
    } catch (error) {
      if (handedOver) await this.turnEnded(bot.id, 'failed');
      else {
        if (this.origins.get(bot.id) === origin) {
          this.forgetAnswer(bot.id);
          if (before) this.origins.set(bot.id, before);
          if (decidedBefore) this.decided.set(bot.id, decidedBefore);
        }
        const { sessions } = this.ctx.deps;
        const state = sessions.routineState(bot.chatSessionId);
        // Someone got there first: it hears when that turn ends. Otherwise its harness could not start, and may still be on its way out.
        if (state === 'idle' || state === 'stopped' || sessions.get(bot.chatSessionId)?.status === 'error') this.retryLater(bot.id);
      }
      this.ctx.deps.log('warn', `bots: ${bot.id} did not get an update: ${errorMessage(error)}`);
    } finally {
      this.delivering.delete(bot.id);
      // Something may have come in meanwhile, and a quick turn may be over already.
      if (this.hasNews(bot.id)) this.schedule(bot.id);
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
    if (this.ctx.automation.stopped || this.checking.has(botId)) return 'skipped';
    this.checking.add(botId);
    try { return await this.look(botId); } finally { this.checking.delete(botId); }
  }

  private async look(botId: string): Promise<'told' | 'nothing' | 'skipped'> {
    const bot = this.ctx.state.bots.find((entry) => entry.id === botId);
    const last = this.ctx.state.checkIns[botId];
    const now = this.ctx.now();
    const hour = new Date(now).getHours();
    if (bot?.proactivity !== 'suggest' || bot.archived || hour < bot.hours.from || hour >= bot.hours.to || last && now - last.at < CHECK_IN_EVERY_MS) return 'skipped';
    // Nothing runs for a bot nobody has asked anything.
    const asked = !!bot.chatSessionId && !!this.ctx.deps.sessions.get(bot.chatSessionId)?.lastUserMessageAt || this.ctx.state.jobs.some((job) => job.botId === botId);
    if (!asked) return 'skipped';
    if (this.hasNews(botId) || !this.reachable(bot)) {
      this.afterNews.add(botId);
      return 'skipped';
    }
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
    await this.deliver(free, updateText([event], true), 'checkin', 'Check-in', { events: new Set(), done: () => remember(now) });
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
    // Not knowing what is in use is no reason to bring it up.
    const folders = await this.ctx.inUse().then((using) => using.folders, () => undefined);
    if (!folders) return 0;
    const used = new Set(folders.map((folder) => worktreeKey(folder)));
    return entries.filter((entry) => !used.has(worktreeKey(entry.path))).length;
  }
}
