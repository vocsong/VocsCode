/** Vocs Bots in the main process: the owner's actions, and what the session manager asks about bot sessions. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { BOT_LIMITS, DEFAULT_CONTEXT_LIMITS, WORKING_JOBS, botProjects, EMPTY_BOTS, isOpenJob, isOverJob, lateNote, type Bot, type BotContextLimit, type BotJobWork, type BotProfile, type BotsSnapshot, type LeftoverResult, type LeftoverScan, userTurnsOnly } from '../../shared/bots';
import { leftLine } from '../../shared/bot-activity';
import type { BotSessionTag, McpServerDef, SessionEventEnvelope, SessionMeta } from '../../shared/types';
import { readUsageLimit, usageLimitOf } from '../../shared/usage-limit';
import type { ReviewAction, InvestigationQuote, ReviewQuote } from '../../shared/review';
import { OWN_REVIEWS } from '../../shared/own-review';
import type { AutoChange, AutoQuote } from '../../shared/review-auto';
import type { ProjectCorrection, ProjectVerification } from '../../shared/project-verification';
import type { JobTestMatrix } from '../../shared/test-matrix';
import type { ProjectCosts } from '../../shared/check-costs';
import type { JobVerification, Tuning } from '../../shared/verification';
import type { ReviewContext } from '../harness/types';
import type { ResolvedServer } from '../mcp/effective';
import { draftRule } from '../review/base';
import { ReviewService } from '../review/service';
import { OwnReviews } from '../review/standalone';
import { SessionEndpoints } from '../mcp/session-endpoints';
import { which } from '../runtime';
import type { SessionBots } from '../session-types';
import { errorMessage } from '../util/async';
import { samePath } from '../util/paths';
import { removeTree } from '../util/remove-tree';
import { git } from '../git/exec';
import { projectCosts } from '../verification/costs';
import { jobVerification } from '../verification/job';
import { ProjectVerifications } from '../verification/project';
import { jobTestMatrix } from '../verification/matrix';
import { setTuning, tuningOf } from '../verification/tuning';
import { holdsWork } from './cleanup';
import { BotDecisions } from './decisions';
import { BotContext, Lanes, newId, type BotsDeps } from './context';
import { BotJobs, type TurnEnd } from './jobs';
import { Leftovers } from './leftovers';
import { BotLimits } from './limits';
import { LocalSync } from './local-sync';
import { recordDecision } from './recaps';
import { asksForReply, chatInstructions, jobInstructions, stateText } from './prompts';
import { newBotId, profileSchema, type BotState } from './store';
import { BotTools } from './tools';
import { BotWakes } from './wakes';
import { dropRestorePoint, projectBase, restoreBranch } from './worktrees';

const DAY_MS = 24 * 60 * 60 * 1000;
function setLimits(bot: Bot, { contextLimit, jobContextLimit }: BotProfile): void {
  if (contextLimit) bot.contextLimit = contextLimit; else delete bot.contextLimit;
  if (jobContextLimit) bot.jobContextLimit = jobContextLimit; else delete bot.jobContextLimit;
}

const CARD_REMINDER = 'card-reminder';
/** How long a finished job stays listed. */
const KEEP_ENDED_MS = 90 * DAY_MS;

export type JobAction = 'stop' | 'drop' | 'clean' | 'start' | 'merge' | 'ask' | 'continue' | 'hold' | 'keep' | 'remove' | 'sync';

export class BotService implements SessionBots {
  private readonly ctx: BotContext;
  private readonly limits: BotLimits;
  private readonly wakes: BotWakes;
  private readonly jobs: BotJobs;
  private readonly decisions: BotDecisions;
  private readonly tool: BotTools;
  private readonly spare: Leftovers;
  private readonly reviews: ReviewService;
  private readonly sync: LocalSync;
  /** Those the user asks for outside a job. */
  readonly own: OwnReviews;
  private readonly projects: ProjectVerifications;
  private readonly lanes = new Lanes();
  /** How often the owner edited each bot since the app started. */
  private readonly edits = new Map<string, number>();
  /** Briefs can be long, and opening a session's worktree can take a while. */
  private readonly endpoints = new SessionEndpoints({ bytes: 256 * 1024, answerMs: 110_000 });
  /** What the user typed to each bot that has not reached it yet. */
  private readonly unread = new Map<string, Set<string>>();
  /** Bots whose running harness was told who they are before the user last changed that, and when one of their tools passed the change on. */
  private readonly outdated = new Map<string, { told?: number }>();
  /** Bots' sessions in the middle of a turn, and whether someone stopped it. */
  private readonly turning = new Map<string, { stopped: boolean; asks?: boolean }>();
  private pruneTimer?: NodeJS.Timeout;
  private ready?: Promise<void>;

  desktopCompute?: import('../bot-compute-desktop').DesktopCompute;
  attachComputeRelay?: (compute: import('../bot-compute-desktop').DesktopCompute) => Promise<void>;

  constructor(private readonly deps: BotsDeps) {
    this.ctx = new BotContext(deps);
    this.projects = new ProjectVerifications(deps.userData);
    this.limits = new BotLimits(this.ctx, () => this.goOn());
    this.wakes = new BotWakes(this.ctx, this.limits, (event) => this.jobs.holdsBack(event));
    this.jobs = new BotJobs(this.ctx, (news, change) => this.wakes.tell(news, change), (botId) => this.wakes.pending(botId), (botId) => !!this.unread.get(botId)?.size, (botId) => this.outdated.has(botId), (botId) => this.wakes.checkInSoon(botId), (botId) => this.wakes.isDeaf(botId), this.limits);
    this.reviews = this.jobs.reviews = new ReviewService(this.ctx, this.limits, this.jobs, (news) => this.wakes.tell(news), (botId, ask) => this.decisions.askFor(botId, ask));
    this.sync = this.jobs.sync = new LocalSync(this.ctx, (news, change) => this.wakes.tell(news, change));
    this.own = new OwnReviews(this.ctx, this.limits, this.reviews);
    this.decisions = new BotDecisions(this.ctx, this.jobs, this.wakes);
    this.tool = new BotTools(this.ctx, this.jobs, this.wakes, this.decisions, (botId) => this.changed(botId), (sessionId, commit) => this.reviews.handOver(sessionId, commit));
    this.spare = new Leftovers({
      stuckMs: this.ctx.waits.stuckMs,
      inUse: () => this.ctx.inUse(), mergedHeads: (root) => deps.github.mergedHeads(root),
      keep: (point) => this.ctx.update((draft) => { draft.restore.push(point); }),
      unkeep: async (point) => { await this.ctx.update((draft) => { draft.restore = draft.restore.filter((entry) => entry.id !== point.id); }); await dropRestorePoint(point); }, ...(deps.trash ? { trash: deps.trash } : {})
    });
  }

  private warn(what: string) {
    return (error: unknown) => this.deps.log('warn', `bots: ${what}: ${errorMessage(error)}`);
  }

  /** Reads saved bots, then picks up what the last run left unfinished. */
  start(): Promise<void> {
    return this.ready ??= (async () => {
      await this.deps.store.load();
      // They need no bot, so they work without the saved ones too.
      await this.own.start().catch(this.warn('own reviews'));
      if (this.deps.store.problem) return;
      if (this.deps.openCompute) {
        this.desktopCompute = await this.deps.openCompute(this);
        this.deps.compute = this.desktopCompute.dispatch;
        await this.attachComputeRelay?.(this.desktopCompute).catch(this.warn('compute relay unavailable'));
      }
      await this.wakes.reconcile();
      await this.tellUnread();
      await this.reviews.start();
      await this.jobs.recover();
      this.reviews.resume();
      await this.sync.start();
      await this.prune();
      this.pruneTimer = setInterval(() => void this.prune().catch(this.warn('restore points')), DAY_MS);
      this.pruneTimer.unref?.();
      this.wakes.retryAll();
      this.limits.arm();
    })();
  }

  /** Whatever waited for a usage limit may be able to go on. */
  private goOn(): void {
    for (const bot of this.ctx.state.bots) this.jobs.launchReady(bot.id);
    this.wakes.retryAll();
    this.reviews.soon();
  }

  /** The user stopped everything the app starts by itself. Read before the saved bots are, so it holds from the first moment. */
  get isAutomationStopped(): boolean { return this.ctx.automation.stopped; }

  /** Main-only scheduler access; compute must not enter normal bot automation or worktree creation. */
  get computeScheduler(): Pick<BotJobs, 'computeCapacity' | 'withComputeSlot'> { return this.jobs; }

  /** Only the user's window comes here. Counts at once, also if it can't be saved. */
  async stopAutomation(): Promise<string> {
    const saving = this.ctx.automation.stopAll();
    this.jobs.automationStopped();
    this.deps.changed();
    const [saved, ...ended] = await Promise.allSettled([saving, this.reviews.stopAll(), this.own.stopAll()]);
    this.deps.changed();
    if (saved.status === 'rejected') throw new Error(`Everything is stopped, but that could not be saved: ${errorMessage(saved.reason)} The app tries again by itself. If Vocs Code closes before that, it goes on after the next start.`);
    for (const one of ended) if (one.status === 'rejected') throw new Error(`Everything is stopped, but that could not be saved for a review: ${errorMessage(one.reason)}`);
    return 'All automation is stopped';
  }

  /** Only the user's window comes here. What waited goes on. Reviews that were ended stay ended. */
  async allowAutomation(): Promise<string> {
    await this.ctx.automation.allow();
    this.deps.changed();
    this.goOn();
    this.sync.soon();
    return 'Automation goes on';
  }

  /** Only the user's window comes here. It changes in what order merges go, never whether one may. */
  async setMergeQueue(on: boolean): Promise<string> {
    await this.jobs.setMergeQueue(on);
    this.deps.changed();
    return on ? 'Merges go one after the other' : 'Merges go as before';
  }

  /** Only the user's window comes here. Neither switch allows a merge or settles a check. */
  async setTuning(change: Partial<Tuning>): Promise<string> {
    await setTuning(this.reviews.store, change);
    this.reviews.soon();
    this.deps.changed();
    return 'Saved';
  }

  /** What checks and reviews of one project took. Only reads. */
  async projectCosts(root: string): Promise<ProjectCosts> {
    this.assertProject(root);
    return projectCosts(root, [this.reviews.store.current, this.own.saved], (id) => this.deps.sessions.get(id), git, this.ctx.now());
  }

  /**
   * What the user typed last time and no bot ever got, because the app closed first. It is told as news and not
   * sent after all: it may be long ago, so nothing starts or merges on the strength of it.
   */
  private async tellUnread(): Promise<void> {
    const { unread } = this.ctx.state;
    if (!unread.length) return;
    await this.wakes.tell(unread.flatMap(({ botId, jobId, item, text }) => {
      if (!jobId) return [{ botId, key: `unread:${item}`, title: 'A message from the user', text: `The user wrote this to you, and Vocs Code closed before you got it:\n${text}\nAnswer it now. If it asks for something only the user can allow, check with them first.` }];
      const job = this.ctx.findJob(jobId);
      this.jobs.neverArrived(item);
      return job && !job.ended ? [{ botId, jobId, key: `unread:${item}`, title: `${jobId} · ${job.title}`, text: `The user wrote this to the job themselves, and Vocs Code closed before it got there:\n${text}\nIf it still makes sense, pass it on with message_job.` }] : [];
    }), (draft) => { draft.unread = []; });
    for (const botId of new Set(unread.flatMap((entry) => entry.jobId ? [] : [entry.botId]))) {
      const bot = this.ctx.state.bots.find((entry) => entry.id === botId);
      if (bot?.chatSessionId && this.deps.sessions.get(bot.chatSessionId)) this.deps.sessions.note(bot.chatSessionId, lateNote(bot.name));
    }
  }

  /** Starts nothing new, and resolves once what the user just typed or clicked is saved. */
  close(): Promise<void> {
    clearInterval(this.pruneTimer);
    this.limits.close();
    this.wakes.close();
    this.jobs.close();
    this.sync.close();
    this.own.close();
    return Promise.all([this.desktopCompute?.close(), this.deps.store.close(), this.reviews.close(), this.own.store.flush(), this.ctx.automation.close().catch(this.warn('automation'))]).then(() => undefined);
  }

  /** The very last thing before the app is gone: what had to wait for that because it runs from that folder. */
  updateHeld(): Promise<void> { return this.sync.finish(); }

  /** Windows is ending every program, in no set order: a job whose agent goes first has not finished what it had running. */
  systemEnding(): void { this.jobs.systemEnding(); }

  /** A job that is being started or written to is at work before its session is. */
  isJobWorking(jobId: string): boolean {
    const job = this.ctx.findJob(jobId);
    return !!job && this.jobs.isWorking(job);
  }

  /** Whether one of the bots' sessions has nothing left to go on with. */
  settled(meta: SessionMeta): boolean { return this.ctx.settled(meta); }

  private async prune(): Promise<void> {
    const now = this.ctx.now();
    const { restore, jobs } = this.ctx.state;
    const expired = restore.filter((point) => point.expiresAt <= now);
    for (const point of expired) await dropRestorePoint(point);
    const old = jobs.filter((job) => !isOpenJob(job) && now - (job.ended?.at ?? now) > KEEP_ENDED_MS);
    if (expired.length || old.length) await this.ctx.update((draft) => {
      draft.restore = draft.restore.filter((point) => !expired.some((gone) => gone.id === point.id));
      draft.jobs = draft.jobs.filter((job) => !old.some((gone) => gone.id === job.id));
    });
    await this.reviews.prune();
    await this.jobs.tidyMergeQueue();
  }

  snapshot(): BotsSnapshot {
    const own = this.own.views();
    const automation = this.ctx.automation.view();
    const ownReviews = { ...(own.length ? { ownReviews: structuredClone(own) } : {}), ...(automation ? { automation: { ...automation } } : {}) };
    if (this.deps.store.problem) return { ...EMPTY_BOTS, ...ownReviews, problem: this.deps.store.problem };
    const { bots, jobs, suggestions, decisions, restore, recaps } = this.ctx.state;
    const reviews = this.reviews.views();
    const { problem } = this.reviews.store;
    const autoReviews = this.reviews.autoView();
    const mergeQueue = this.jobs.mergeQueue();
    const tuning = tuningOf(this.reviews.store);
    return structuredClone({
      ...ownReviews, ...(reviews.length ? { reviews } : {}), ...(problem ? { reviewProblem: problem } : {}), ...(autoReviews ? { autoReviews } : {}), ...(mergeQueue ? { mergeQueue } : {}), ...(tuning.reuse || tuning.limits ? { tuning } : {}),
      recaps: recaps ?? [],
      bots: bots.map((bot) => this.limits.shownBot(bot)),
      jobs: jobs.map((job) => job.ended ? job : { ...this.limits.shown(job), live: this.jobs.live(job) }), suggestions, decisions, restore
    });
  }

  /** For a window that has just opened: with what the user has to be told, which is said once. */
  openingSnapshot(): BotsSnapshot {
    const { notice } = this.ctx.state;
    if (!notice) return this.snapshot();
    void this.ctx.update((draft) => { delete draft.notice; }).catch(this.warn('notice'));
    return { ...this.snapshot(), notice };
  }

  // ---- what the session manager asks ----------------------------------------------------------

  private botOf(meta: SessionMeta): Bot | undefined {
    return this.ctx.state.bots.find((bot) => bot.id === meta.bot?.botId);
  }

  instructions(meta: SessionMeta): string | undefined {
    const bot = this.botOf(meta);
    if (!bot || meta.bot?.role === 'review') return;
    if (meta.bot?.role !== 'job') {
      this.outdated.delete(bot.id);
      return this.chatText(bot);
    }
    const job = this.ctx.findJob(meta.bot.jobId);
    if (!job) return;
    // Antigravity gets these in front of each message from its bot, and the first of those is the brief.
    const isFirst = meta.config.harness === 'antigravity' && job.briefs?.[meta.id] !== undefined;
    const brief = job.ownBriefs?.[meta.id] ?? (meta.id === job.builderSessionId ? job.brief : undefined);
    return jobInstructions(bot, job, isFirst ? undefined : brief, this.pullRequestRule(job.projectRoot), meta.id === job.builderSessionId ? this.reviews.owns(job) : undefined);
  }

  /** Reviewers keep the app's own setting. */
  contextLimit(meta: SessionMeta): BotContextLimit {
    const bot = this.botOf(meta);
    if (!bot || !meta.bot || meta.bot.role === 'review') return 'app';
    return (meta.bot.role === 'chat' ? bot.contextLimit : bot.jobContextLimit) ?? DEFAULT_CONTEXT_LIMITS[meta.bot.role];
  }

  outOfUsage(meta: SessionMeta): boolean { return this.limits.blocksSession(meta); }

  review(meta: SessionMeta): ReviewContext | undefined { return meta.bot?.botId === OWN_REVIEWS ? this.own.context(meta) : this.reviews.context(meta); }

  /** Whether the user wants a project's pull requests to begin as drafts. Undefined: they have not said. */
  private pullRequestRule(root: string): 'draft' | 'ready' | undefined { return this.deps.settings().folderSessionDefaults?.[root]?.pullRequests; }

  private chatText(bot: Bot): string {
    const projects = botProjects(bot, this.deps.settings().folders);
    return chatInstructions(bot, projects, projects.filter((root) => this.pullRequestRule(root) === 'draft'));
  }

  /** What each project's own rules say about drafts, for the user to confirm. Reads only. */
  async draftRules(): Promise<{ root: string; file: string; says: string }[]> {
    const found = await Promise.all(this.deps.settings().folders.map(async (root) => {
      const base = await projectBase(root);
      const rule = base && await draftRule(root, base.sha);
      return rule ? [{ root, ...rule }] : [];
    }));
    return found.flat();
  }

  /** What the user changed about a bot since its harness was told who it is. Asking for it passes it on. */
  private changed(botId: string): string | undefined {
    const change = this.outdated.get(botId);
    // What was called in one breath with the first call was called without having read this, too.
    if (!change || change.told !== undefined && Date.now() - change.told >= this.ctx.waits.readMs) return;
    change.told ??= Date.now();
    return this.chatText(this.ctx.bot(botId));
  }

  /** For a job only whether the app reviews it: its builder has a tool more then, and is told so. */
  revision(meta: SessionMeta): string {
    const bot = this.botOf(meta);
    if (meta.bot?.role === 'job') {
      const job = this.ctx.findJob(meta.bot.jobId);
      return job && meta.id === job.builderSessionId && this.reviews.owns(job) || '';
    }
    return JSON.stringify([bot && this.edits.get(bot.id), bot && botProjects(bot, this.deps.settings().folders)]);
  }

  /** Every change the owner makes to a bot goes through here: it decides again about its merges at once, and its next turn knows. */
  private async editing<T>(botId: string, change: () => Promise<T>): Promise<T> {
    const before = this.chatText(this.ctx.bot(botId));
    this.jobs.reconsider(botId);
    const result = await change();
    // Once more, for what it asked while this was being saved.
    this.jobs.reconsider(botId);
    if (this.chatText(this.ctx.bot(botId)) !== before) this.outdated.set(botId, {});
    this.edits.set(botId, (this.edits.get(botId) ?? 0) + 1);
    return result;
  }

  async tools(sessionId: string, current: () => boolean): Promise<ResolvedServer[]> {
    const bot = this.deps.sessions.get(sessionId)?.bot;
    const job = bot?.role === 'job' ? this.ctx.findJob(bot.jobId) : undefined;
    if (!bot || bot.role !== 'chat' && !(job && sessionId === job.builderSessionId && this.reviews.owns(job))) return [];
    const { botId } = bot;
    const endpoint = await this.endpoints.open(sessionId, current, async (input) => JSON.stringify(await (job ? this.tool.submit(sessionId, input) : this.tool.call(botId, input))));
    if (!endpoint) throw new Error('This bot’s tools could not start.');
    const node = which('node');
    const def: McpServerDef = {
      id: 'vocs-bots', builtin: 'vocs-bots', transport: 'stdio', command: node ?? process.execPath, args: [this.deps.serverPath], timeoutMs: 110_000,
      env: { ...(node ? {} : { ELECTRON_RUN_AS_NODE: '1' }), VOCS_BOTS_URL: endpoint.url, VOCS_BOTS_TOKEN: endpoint.token, ...(job ? { VOCS_BOTS_FOR: 'job' } : {}) }
    };
    return [{ def, missing: [], secretEnvKeys: ['VOCS_BOTS_TOKEN'], secretHeaderKeys: [] }];
  }

  release(sessionId: string): void { this.endpoints.revoke(sessionId); }

  typed({ bot, id }: SessionMeta, { item, text, machine }: { item: string; text: string; machine?: string }): void {
    if (!bot || bot.role === 'review') return;
    const { botId } = bot;
    if (bot.role === 'chat') this.deps.compute?.typed(botId, item, text, machine);
    const failed = this.warn(`${botId} message`);
    const jobId = bot.role === 'job' ? bot.jobId : undefined;
    // If the app closes before it has arrived, the bot still has to hear of it.
    void this.ctx.update((draft) => {
      if (bot.role === 'chat') {
        const recap = draft.recaps?.findLast((entry) => entry.sessionId === id);
        if (recap && !recap.before && !draft.recaps?.some((entry) => entry.before === item && entry.sessionId === id)) recap.before = item;
      }
      draft.unread.push({ botId, ...(jobId ? { jobId } : {}), item, text: text.trim().slice(0, BOT_LIMITS.brief) || '(something without words)' });
    }).catch(failed);
    if (jobId) {
      void this.jobs.userWritesTo(jobId, item, text).catch(failed);
      return;
    }
    this.unread.set(botId, (this.unread.get(botId) ?? new Set<string>()).add(item));
    void this.jobs.userSaid(botId, text).catch(failed);
  }

  /** It has arrived, or never will. */
  private settle(botId: string, item: string): void {
    this.unread.get(botId)?.delete(item);
    void this.ctx.update((draft) => { draft.unread = draft.unread.filter((entry) => entry.item !== item); }).catch(this.warn(`${botId} message`));
  }

  userTurn(meta: SessionMeta, { item, withState }: { item: string; withState: boolean }): string | undefined {
    const bot = this.botOf(meta);
    if (!bot || meta.bot?.role === 'review') return;
    if (meta.bot?.role === 'job') {
      const first = withState ? this.jobs.lookFirst(meta.bot.jobId) : undefined;
      return first && `<vocs-code-state>\n${first}\n</vocs-code-state>`;
    }
    const news = this.wakes.userTurn(bot.id, item, withState);
    void this.jobs.userWrote(bot.id).catch(this.warn(`${bot.id} limits`));
    if (!withState) return;
    const lines = this.ctx.state.jobs.filter((job) => job.botId === bot.id && !isOverJob(job)).map((job) => this.jobs.line(job, bot));
    const compute = this.deps.compute;
    if (!compute) return stateText(lines, news);
    const turn = compute.intent(bot.id, item);
    return stateText([...lines, ...compute.lines(bot.id)], news, turn.blocked ?? turn.machine?.label ?? 'local');
  }

  delivered({ bot }: SessionMeta, item: string): void {
    if (!bot || bot.role === 'review') return;
    this.settle(bot.botId, item);
    if (bot.role === 'job') { this.jobs.userWroteTo(bot.jobId, item, true); return; }
    this.wakes.delivered(bot.botId, item);
    const held = this.ctx.state.bots.find(({ id }) => id === bot.botId);
    if (held?.held || held?.restored) void this.setHeld(bot.botId, false).catch(this.warn(`${bot.botId} message`));
    // Editing an earlier message takes away everything after it.
    this.jobs.restoreCards(bot.botId);
  }

  undelivered({ bot }: SessionMeta, item: string): void {
    if (!bot || bot.role === 'review') return;
    this.settle(bot.botId, item);
    if (bot.role === 'job') this.jobs.userWroteTo(bot.jobId, item, false);
    else this.wakes.undelivered(bot.botId, item);
  }

  /** Stopping a bot also stops what it was asking for, and one of its jobs is not what it called ready any more. */
  halted({ id, bot }: SessionMeta): void {
    if (bot?.role === 'review') { (bot.botId === OWN_REVIEWS ? this.own : this.reviews).halted(id); return; }
    this.ctx.forgetBackground(id);
    const turn = this.turning.get(id);
    if (turn) turn.stopped = true;
    if (bot?.role === 'job') this.jobs.halt(bot.jobId, id, !!turn);
    else if (bot) this.jobs.reconsider(bot.botId);
  }

  nameOf(meta: SessionMeta): string | undefined { return this.botOf(meta)?.name; }

  /** A job reports through its bot, and a bot with nothing to say stays quiet. So does one that only has to wait for a usage limit. */
  quietTurn(meta: SessionMeta, turn: Parameters<SessionBots['quietTurn']>[1]): boolean {
    return meta.bot?.role === 'job' || meta.bot?.role === 'review' || !!usageLimitOf(turn) || !!meta.bot && this.wakes.isSilent(meta.bot.botId);
  }

  onEvent({ sessionId, event }: SessionEventEnvelope): void {
    const reviewer = this.deps.sessions.get(sessionId);
    if (reviewer?.bot?.role === 'review') { (reviewer.bot.botId === OWN_REVIEWS ? this.own : this.reviews).onEvent(reviewer, event); return; }
    this.jobs.onEvent(sessionId, event);
    if (event.type !== 'item.upsert' && event.type !== 'status' && event.type !== 'approval.request') return;
    const meta = this.deps.sessions.get(sessionId);
    const owner = meta?.bot;
    if (!owner) return;
    if (event.type === 'approval.request') {
      const turn = this.turning.get(sessionId);
      if (turn) turn.asks = true;
      return;
    }
    if (event.type === 'status') {
      if (event.status !== 'running') return;
      const known = this.turning.get(sessionId);
      if (!known) this.limits.began(sessionId);
      const turn = known ?? { stopped: false };
      this.turning.set(sessionId, turn);
      const answered = turn.asks;
      turn.asks = false;
      // Stopping takes the question back, and the turn that asked it runs for another moment. That is no new one.
      if (answered && turn.stopped) return;
      this.ctx.wentOn(sessionId);
      if (owner.role === 'job') this.jobs.began(owner.jobId, sessionId, !known);
      return;
    }
    const { item } = event;
    if (owner.role === 'job' && item.kind === 'tool') this.reviews.saw(owner.jobId, sessionId, item);
    if (owner.role === 'job' && item.kind === 'approval') {
      const resolved = !!item.decision;
      void this.ctx.update((draft) => recordDecision(draft, owner.jobId, `${sessionId}:${item.id}`, resolved)).catch(this.warn(`${owner.jobId} decision`));
    }
    // A command such as /context completes a turn without asking the model anything.
    if (item.kind === 'tool' || item.kind === 'turn' && item.status === 'completed' && item.usage?.outputTokens !== 0) this.limits.worked(meta);
    if (item.kind === 'turn') {
      const turn = this.turning.get(sessionId);
      // A harness that is cleared away after a crash can still close a turn that was counted as over already.
      if (item.status === 'interrupted' && !turn) return;
      // Whether someone stopped it is known better here: to a harness its own crash can be an interruption, and a stop an error.
      const status = item.status === 'completed' ? 'completed' : turn?.stopped ? 'interrupted' : 'failed';
      const limit = status === 'failed' ? usageLimitOf(item, this.ctx.now()) : undefined;
      this.turnOver(meta, owner, { id: item.id, status, ...(status === 'failed' && item.error ? { error: item.error } : {}), ...(limit ? { limit } : {}) });
    }
    else if (owner.role === 'job') return;
    else if (item.kind === 'user' && item.routine) this.wakes.routineFired(owner.botId, item.routine.id, item.id);
    else if (item.kind === 'info' && item.mergeRequest?.outcome) this.jobs.onMergeCard(item.id, item.mergeRequest);
  }

  private turnOver(meta: SessionMeta, owner: BotSessionTag, turn: TurnEnd): void {
    const { botId } = owner;
    this.turning.delete(meta.id);
    if (turn.limit) void (owner.role === 'job' ? this.jobs.limited(owner.jobId, meta, turn.limit) : this.limits.hit(meta, turn.limit, () => undefined)).catch(this.warn(`${botId} limit`));
    if (owner.role === 'job') this.jobs.onTurn(meta.id, turn);
    else {
      // Read before the turn is over: what comes next has an origin of its own.
      const alone = turn.status === 'completed' && !['user', 'answer'].includes(this.wakes.origin(botId)) && !this.wakes.wasTold(botId, CARD_REMINDER);
      void this.wakes.turnEnded(botId, turn.status, turn.cut ? undefined : turn.id, !!turn.limit).then(() => alone ? this.remindOfCard(botId, meta.id) : undefined).catch(this.warn(`${botId} turn`));
    }
  }

  /** Not every harness ends a turn it is stopped in, crashes in, or began for a message it then refused. */
  private endCutTurns(): void {
    for (const [sessionId, { stopped }] of this.turning) {
      const meta = this.deps.sessions.get(sessionId);
      if (!meta?.bot) this.turning.delete(sessionId);
      else if (this.ctx.settled(meta)) {
        const error = stopped ? undefined : meta.statusDetail;
        const limit = readUsageLimit(error, this.ctx.now());
        this.turnOver(meta, meta.bot, { id: newId('ev'), status: stopped ? 'interrupted' : 'failed', ...(error ? { error } : {}), ...(limit ? { limit } : {}), cut: 'stopped' });
      }
    }
  }

  onSessionsChanged(): void {
    this.reviews.soon();
    this.own.soon();
    this.jobs.onSessionsChanged();
    this.sync.look();
    this.endCutTurns();
    this.wakes.retryAll();
    // Before the window gets the sessions, so a job never looks forgotten between its turn and its report.
    this.jobs.showLive();
  }

  windowFocused(focused: boolean): void { this.wakes.windowFocused(focused); }

  // ---- the owner's actions --------------------------------------------------------------------

  /** The bot's own folder: its conversation has to run somewhere, and that is no project. */
  private home(botId: string): string { return path.join(this.deps.userData, 'bots', botId); }

  async create(profile: BotProfile): Promise<Bot> {
    const at = this.ctx.now();
    const bot = await this.ctx.update((draft) => {
      const created: Bot = { ...profile, id: newBotId(profile.name, draft.bots), createdAt: at, updatedAt: at, chatSessionId: null, memory: [] };
      draft.bots.push(created);
      return created;
    });
    await this.openChat(bot.id);
    return this.ctx.bot(bot.id);
  }

  /** The conversation, made on first use. Nothing runs until something is sent to it. */
  openChat(botId: string): Promise<string> {
    return this.lanes.run(botId, async () => {
      const bot = this.ctx.bot(botId);
      if (bot.archived) throw new Error('Restore this bot first.');
      if (bot.chatSessionId && this.deps.sessions.get(bot.chatSessionId)) return bot.chatSessionId;
      const home = this.home(botId);
      await fs.mkdir(home, { recursive: true });
      const meta = await this.deps.sessions.createForBot({
        title: bot.name,
        // The conversation is gated on its own; this only has to be a mode every harness offers.
        config: { harness: bot.harness, ...(bot.model ? { model: bot.model } : {}), ...(bot.effort ? { effort: bot.effort } : {}), projectRoot: home, permissionMode: 'ask', useWorktree: false }
      }, { botId, role: 'chat' });
      await this.ctx.editBot(botId, (draft) => { draft.chatSessionId = meta.id; });
      return meta.id;
    });
  }

  async update(botId: string, profile: BotProfile): Promise<Bot> {
    const before = this.ctx.bot(botId);
    const kept = Object.keys(profileSchema.shape).filter((key) => key !== 'contextLimit' && key !== 'jobContextLimit') as (keyof BotProfile)[];
    // A session looks these up before each turn, so its runtime can stay.
    if (kept.every((key) => JSON.stringify(before[key]) === JSON.stringify(profile[key]))) return this.ctx.editBot(botId, (draft) => { setLimits(draft, profile); return structuredClone(draft); });
    const moved = before.harness !== profile.harness || JSON.stringify(before.model) !== JSON.stringify(profile.model);
    const chat = before.chatSessionId ? this.deps.sessions.get(before.chatSessionId) : undefined;
    if (moved && chat && !this.ctx.settled(chat)) throw new Error('This bot is in the middle of a turn. Change its harness or model once it is idle.');
    await this.editing(botId, () => this.ctx.editBot(botId, (draft) => {
      Object.assign(draft, profile);
      // An unset choice has to clear the old one, which a merge alone would keep.
      if (!profile.jobHarness) delete draft.jobHarness;
      if (!profile.model) delete draft.model;
      if (!profile.effort) delete draft.effort;
      if (!profile.afterMerge) delete draft.afterMerge;
      if (profile.maxWorkingJobs === undefined) delete draft.maxWorkingJobs;
      setLimits(draft, profile);
    }));
    if ((profile.maxWorkingJobs ?? WORKING_JOBS.default) > (before.maxWorkingJobs ?? WORKING_JOBS.default)) this.jobs.launchReady(botId);
    if (profile.afterMerge) await this.sync.forget(botId);
    if (chat && (moved || before.name !== profile.name)) await this.deps.sessions.reconfigureForBot(chat.id, { name: profile.name, ...(moved ? { runsOn: profile } : {}) });
    const effort = profile.effort ?? this.deps.settings().defaultEffort;
    if (chat && effort && (before.harness !== profile.harness || before.effort !== profile.effort)) await this.deps.sessions.setEffort(chat.id, effort);
    if (profile.proactivity !== 'off' && !userTurnsOnly(profile)) this.wakes.schedule(botId);
    else await this.jobs.switchedOff(botId);
    return this.ctx.bot(botId);
  }

  /** A clean conversation; what the bot remembers stays. */
  async startFresh(botId: string): Promise<string> {
    const { chatSessionId } = this.ctx.bot(botId);
    this.jobs.reconsider(botId);
    if (chatSessionId && this.deps.sessions.get(chatSessionId)) await this.deps.sessions.archiveForBot(chatSessionId);
    await this.ctx.editBot(botId, (draft) => { draft.chatSessionId = null; });
    const chat = await this.openChat(botId);
    this.jobs.restoreCards(botId);
    return chat;
  }

  async setArchived(botId: string, archived: boolean): Promise<void> {
    if (archived && this.ctx.state.jobs.some((job) => job.botId === botId && !job.ended)) throw new Error('Finish or drop its open jobs first.');
    await this.ctx.editBot(botId, (draft) => { if (archived) draft.archived = true; else delete draft.archived; });
    const { chatSessionId } = this.ctx.bot(botId);
    if (chatSessionId && this.deps.sessions.get(chatSessionId)) await this.deps.sessions.archiveForBot(chatSessionId, archived);
  }

  /** Forgets the bot, its memory and its conversation. Job sessions stay in the archive. */
  async remove(botId: string): Promise<void> {
    if (this.ctx.state.jobs.some((job) => job.botId === botId && !isOverJob(job))) throw new Error('Finish or drop its open jobs first.');
    const holds = this.ctx.state.jobs.find((job) => job.botId === botId && isOpenJob(job));
    if (holds) throw new Error(holdsWork(holds.cleanup?.why) ? `Its ended job “${holds.title}” still holds work. Remove that first, under Ended in its Jobs panel.` : `The folder of its ended job “${holds.title}” is still in use. Try again once that is over.`);
    for (const meta of this.deps.sessions.list().filter((entry) => entry.bot?.botId === botId && entry.bot.role === 'chat')) await this.deps.sessions.deleteForBot(meta.id);
    await this.ctx.update((draft) => {
      const other = (entry: { botId: string }) => entry.botId !== botId;
      draft.bots = draft.bots.filter((bot) => bot.id !== botId);
      draft.jobs = draft.jobs.filter(other);
      draft.suggestions = draft.suggestions.filter(other);
      draft.decisions = draft.decisions.filter(other);
      draft.events = draft.events.filter(other);
      draft.unread = draft.unread.filter(other);
      delete draft.checkIns[botId];
    });
    await this.reviews.forgetBot(botId);
    await removeTree(this.home(botId));
  }

  /** `id` absent adds; empty text removes. */
  async setMemory(botId: string, text: string, id?: string): Promise<void> {
    await this.editing(botId, () => this.ctx.editBot(botId, (draft) => {
      const entry = draft.memory.find((memory) => memory.id === id);
      if (id && !entry) throw new Error('That memory is already gone.');
      if (!text.trim()) draft.memory = draft.memory.filter((memory) => memory !== entry);
      else if (entry) Object.assign(entry, { text: text.trim(), by: 'you', at: this.ctx.now() });
      else {
        if (draft.memory.length >= BOT_LIMITS.memories) throw new Error('This bot’s memory is full. Remove something first.');
        draft.memory.push({ id: newId('mem'), text: text.trim(), by: 'you', at: this.ctx.now() });
      }
    }));
  }

  /** What exactly holds the job's pull request. Only reads. */
  async verification(jobId: string): Promise<JobVerification> {
    const job = this.ctx.job(jobId);
    const { store } = this.reviews;
    const review = this.reviews.views().find((entry) => entry.jobId === jobId);
    // A report can have gone since the reviews were last looked at.
    const rounds = await Promise.all((review?.rounds ?? []).map(async (round) => {
      const report = store.current.attempts.find(({ id }) => id === round.id)?.report;
      return report && await store.kept(report) === undefined ? { ...round, unverifiable: true } : round;
    }));
    const { reuse } = tuningOf(store);
    if (!review) return reuse ? jobVerification(job, undefined, undefined, undefined, true) : jobVerification(job, undefined);
    return jobVerification(job, { ...review, rounds }, undefined, ({ head, base, baseBranch }) => this.reviews.standsOn(jobId, { head, base, target: baseBranch }), reuse);
  }

  /** Which test groups of its pull request's newest CI run really ran. Only reads. */
  testMatrix(jobId: string): Promise<JobTestMatrix> { return jobTestMatrix(this.ctx.job(jobId)); }

  reviewQuote(jobId: string): Promise<ReviewQuote> { return this.reviews.quote(jobId); }

  investigationQuote(jobId: string, finding: string): Promise<InvestigationQuote> { return this.reviews.questionQuote(jobId, finding); }

  /** `head`: the commit the user was shown before they agreed to it. */
  async reviewAction(jobId: string, input: ReviewAction): Promise<string> {
    this.ctx.job(jobId);
    switch (input.action) {
      case 'start': return this.reviews.request(jobId, input);
      case 'investigate': return this.reviews.requestInvestigation(jobId, input);
      case 'stop': return this.reviews.stopByUser(jobId);
      case 'pause': return this.reviews.pause(jobId);
      case 'resume': return this.reviews.goOnByUser(jobId);
      case 'repair': return this.reviews.repairByUser(jobId, true);
      case 'no-repair': return this.reviews.repairByUser(jobId, false);
    }
  }

  autoReviewQuote(scope: 'project' | 'job', key: string): Promise<AutoQuote> { return this.reviews.autoQuote(scope, key); }

  /** Only the user's window comes here. */
  async setAutoReview(change: AutoChange): Promise<string> {
    if (change.scope === 'bot') this.ctx.bot(change.key);
    await this.reviews.setAuto(change);
    if (change.scope === 'bot' && change.mode === 'repair') return 'It goes by what each project says';
    return change.mode === 'off' ? 'Nothing is reviewed by itself here any more' : change.mode === 'review' ? 'Reviewed by itself, without repair' : 'Reviewed and repaired by itself';
  }

  /** The project was taken out of the app. If it comes back, it begins without a switch. */
  async forgetProject(root: string): Promise<void> {
    await this.start();
    if (!this.reviews.store.problem) await this.reviews.auto.forget(({ scope, key }) => scope === 'project' && samePath(key, root));
  }

  async jobAction(jobId: string, action: JobAction, agreed?: string[]): Promise<string> {
    this.ctx.job(jobId);
    switch (action) {
      case 'stop': {
        const late = this.jobs.isSending(jobId);
        const held = await this.jobs.stop(jobId, true);
        const said = late ? 'Stopped, but GitHub already has its merge' : held ? 'Stopped. It will ask before it merges.' : 'Stopped';
        const left = leftLine(this.jobs.live(this.ctx.job(jobId)));
        return left ? `${said.replace(/\.$/, '')}. ${left}` : said;
      }
      case 'merge':
        await this.jobs.letThrough(jobId);
        return this.isAutomationStopped ? 'You stopped all automation, so it asks you once it’s ready' : 'It merges once it’s ready and its checks pass';
      case 'ask': {
        const late = this.jobs.isSending(jobId);
        await this.jobs.askFirst([this.ctx.job(jobId)], true);
        return late ? 'Too late to hold this one back: GitHub already has its merge' : 'It will ask you first';
      }
      case 'drop': {
        const said = await this.jobs.finish(jobId, 'dropped', 'The user dropped it.', true);
        const { cleanup, ended } = this.ctx.job(jobId);
        // It landed a moment before.
        if (ended?.outcome !== 'dropped') return said;
        if (cleanup?.state === 'blocked') return `Dropped, but not cleaned up: ${cleanup.reason}`;
        if (cleanup?.state === 'pending') return 'Dropped. Its clean-up is still going.';
        return this.ctx.state.restore.some((point) => point.jobId === jobId) ? 'Dropped and cleaned up. What it had is kept for 30 days.' : 'Dropped and cleaned up.';
      }
      case 'clean':
        await this.jobs.retryCleanup(jobId);
        return this.cleaned(jobId, 'Cleaned up.');
      case 'keep':
        await this.jobs.retryCleanup(jobId, 'keep');
        return this.cleaned(jobId, 'There was nothing left to keep, so it is cleaned up.');
      case 'remove':
        await this.jobs.retryCleanup(jobId, 'discard', agreed);
        return this.cleaned(jobId, 'Removed.');
      case 'start':
        await this.jobs.retryStart(jobId);
        return 'Starting';
      case 'sync': return this.sync.now(jobId);
      case 'continue': return this.jobs.continueNow(jobId);
      case 'hold': return this.jobs.hold(jobId);
    }
  }

  /** How a clean-up the user asked for went, in the words of the job's card. */
  private cleaned(jobId: string, done: string): string {
    const { cleanup } = this.ctx.job(jobId);
    if (cleanup?.state === 'blocked') return cleanup.reason ?? 'It could not be cleaned up.';
    if (cleanup?.state === 'pending') return 'Its clean-up is still going.';
    return this.ctx.state.restore.some((point) => point.jobId === jobId && !point.landed) ? `${done} What it had is kept for 30 days.` : done;
  }

  jobWork(jobId: string): Promise<BotJobWork> { return this.jobs.work(jobId); }

  private setHeld(botId: string, held: boolean): Promise<void> {
    return this.ctx.editBot(botId, (draft) => { if (held) draft.held = true; else { delete draft.held; delete draft.restored; } });
  }

  /** What the user decides about a bot that waits for a usage limit. Its jobs are decided on one by one. */
  async limitAction(botId: string, action: 'continue' | 'hold'): Promise<string> {
    const bot = this.ctx.bot(botId);
    if (!this.limits.shownBot(bot).limit) throw new Error('It is not waiting for a usage limit any more.');
    await this.setHeld(botId, action === 'hold');
    if (action === 'hold') return `${bot.name} waits until you write`;
    await this.limits.tryNow(bot);
    return 'Trying again now';
  }

  /** Keeps what a routine of a paused bot asks for until the bot can do it. Says whether it did. */
  async keepRoutine(sessionId: string, routine: { id: string; name: string; prompt: string }): Promise<boolean> {
    const tag = this.deps.sessions.get(sessionId)?.bot;
    const bot = tag?.role === 'chat' ? this.ctx.state.bots.find(({ id }) => id === tag.botId) : undefined;
    if (!bot || !bot.held && !bot.restored && !this.limits.blocksChat(bot)) return false;
    await this.wakes.oweRoutine(bot.id, routine, routine.prompt, bot.restored ? 'you were on hold, because the saved bots had been damaged' : undefined);
    return true;
  }

  /** Only the user's window comes here. Without an answer the question was dismissed. */
  async answerDecision(id: string, answer?: { chosen: number[]; words?: string | undefined }): Promise<void> {
    await this.decisions.answer(id, answer && { chosen: answer.chosen, ...(answer.words ? { words: answer.words } : {}) });
  }

  /** It asked in its text for a reply, by itself, and nothing is on a card. It is reminded once, and not of what it says to that. */
  private async remindOfCard(botId: string, chat: string): Promise<void> {
    const open = () => this.decisions.open(botId).length > 0 || this.ctx.state.jobs.some((job) => job.botId === botId && !job.ended && (!!job.mergeRequest?.cardId || this.ctx.sessionsOf(job).some(({ status }) => status === 'awaiting')));
    if (open()) return;
    const items = await this.deps.sessions.transcript(chat);
    const from = items.findLastIndex((item) => item.kind === 'user');
    const said = items.slice(from + 1).findLast((item) => item.kind === 'assistant');
    if (said?.kind !== 'assistant' || !asksForReply(said.text) || open()) return;
    await this.wakes.tell({ botId, key: CARD_REMINDER, title: 'Put it on a card', text: 'Your last message asked the user to reply with something, but nothing waits for them on a card, and they may never find it. If you need their decision, call ask_decision now, or request_merge with ask for a merge. Otherwise call nothing_to_report. Do nothing else.' });
  }

  async answerSuggestion(id: string, answer: 'started' | 'later' | 'never'): Promise<void> {
    const suggestion = this.ctx.state.suggestions.find((entry) => entry.id === id);
    if (suggestion?.state !== 'open') throw new Error('That suggestion was already answered.');
    const bot = this.ctx.bot(suggestion.botId);
    const settle = (draft: BotState) => { for (const entry of draft.suggestions) if (entry.id === id) entry.state = answer; };
    if (answer === 'started') {
      const { projectRoot, title, brief } = suggestion;
      if (!botProjects(bot, this.deps.settings().folders).some((root) => samePath(root, projectRoot))) throw new Error('This bot no longer covers that project.');
      const job = await this.jobs.start(bot.id, { projectRoot, title, brief }, settle);
      if (bot.chatSessionId) this.deps.sessions.postCard(bot.chatSessionId, { text: `Job: ${title}`, botJob: job.id });
      await this.wakes.tell({ botId: bot.id, jobId: job.id, key: `suggestion:${id}`, title: `${job.id} · ${title}`, quiet: true, text: 'The user accepted your suggestion, so this job started.' });
      return;
    }
    if (answer === 'later') {
      await this.ctx.update(settle);
      return;
    }
    if (bot.memory.length >= BOT_LIMITS.memories) throw new Error('This bot’s memory is full, so it could not remember that. Remove something first.');
    await this.editing(bot.id, () => this.ctx.update((draft) => {
      settle(draft);
      draft.bots.find((candidate) => candidate.id === bot.id)?.memory.push({ id: newId('mem'), text: `Don’t suggest “${suggestion.title}” or work like it.`, by: 'you', at: this.ctx.now() });
    }));
  }

  /** Puts cleaned-up work back as a branch, and says which one. */
  async restore(id: string): Promise<string> {
    const point = this.ctx.state.restore.find((entry) => entry.id === id);
    if (!point) throw new Error('That restore point is gone.');
    const branch = await restoreBranch(point);
    await this.ctx.update((draft) => { draft.restore = draft.restore.filter((entry) => entry.id !== id); });
    return branch;
  }

  /** Records a 30-day Git restore point created outside a bot job (e.g. force-dropping a dirty session worktree). */
  async recordRestorePoint(point: import('../../shared/bots').BotRestorePoint): Promise<void> {
    if (this.deps.store.problem) return;
    await this.ctx.update((draft) => {
      if (!draft.restore.some((entry) => entry.id === point.id)) draft.restore.push(point);
    });
  }

  /** Folders and branches held by open bot jobs and other app profiles (for the unified worktree janitor). */
  inUse(): Promise<{ folders: string[]; branches: string[] }> {
    return this.ctx.inUse();
  }

  /** Only folders the app already knows as projects. */
  scanLeftovers(root: string): Promise<LeftoverScan> {
    this.assertProject(root);
    return this.spare.scan(root);
  }

  project(root: string): Promise<ProjectVerification> {
    this.assertProject(root);
    return this.projects.read(root);
  }

  correctProject(correction: ProjectCorrection): Promise<ProjectVerification> {
    this.assertProject(correction.root);
    return this.projects.correct(correction);
  }

  private assertProject(root: string): void {
    const known = [...this.deps.settings().folders, ...this.deps.sessions.list().map((meta) => meta.config.projectRoot)];
    if (!known.some((folder) => folder && samePath(folder, root))) throw new Error('That folder is not one of your projects.');
  }

  removeLeftovers(scanId: string, ids: readonly string[]): Promise<LeftoverResult[]> { return this.spare.remove(scanId, ids); }
}
