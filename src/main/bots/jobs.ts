/**
 * Runs jobs from request to cleanup. The bot and the user say what should happen; what is finished,
 * landed or safe to remove is decided here, from sessions, Git and GitHub.
 */
import path from 'node:path';
import {
  isOpenJob, mergeWaits, MAX_AUTO_TURNS, MAX_CHECK_FAILURES, MAX_WORKING_JOBS, type Bot, type BotJob, type BotJobOutcome, type BotJobPr, type BotRestorePoint
} from '../../shared/bots';
import { closestPermissionMode } from '../../shared/harness-meta';
import { resolveNewSessionDefaults } from '../../shared/session-defaults';
import type { EffortLevel, GitMergeRequest, MergeCard, SessionMeta, TranscriptItem } from '../../shared/types';
import { git, gitRoot } from '../git/exec';
import type { PrFacts } from '../git/github';
import { errorMessage } from '../util/async';
import { exists } from '../util/fs';
import { isWithin, samePath } from '../util/paths';
import { Lanes, newId, type BotContext, type NewEvent } from './context';
import { allows, mergeWords, type MergeWords } from './merge-words';
import type { BotState } from './store';
import {
  checkoutState, deleteBranch, dropRestorePoint, isAncestor, isHalfRemoved, LandedChanges, listWorktrees, projectBase, registeredAt, removeCheckout, saveRestorePoint, worktreeKey, type WorktreeEntry
} from './worktrees';

/** GitHub lists a new commit's checks some seconds after the push, so none yet doesn't mean there are none. */
const CHECKS_APPEAR_MS = 90_000;

type Turn = Extract<TranscriptItem, { kind: 'turn' }>;

export interface JobInput {
  projectRoot: string;
  title: string;
  brief: string;
  effort?: EffortLevel;
  after?: string;
  from?: string;
  /** The user's message it came from. */
  askedIn?: string;
}

interface Tip {
  name: string;
  head: string;
}

/** One checkout and its branches, looked at and cleared to go. */
interface CleanupStep {
  path?: string;
  head: string;
  changed: string[];
  branches: Tip[];
  /** Commits that are nowhere else, and the name to bring each back under. */
  keep: Tip[];
}

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
const some = (names: readonly string[]): string => names.slice(0, 4).join(', ') + (names.length > 4 ? ` and ${names.length - 4} more` : '');

/** Long output keeps its opening and its end, where agents put the point and the result. */
export function shorten(text: string, limit: number): string {
  const trimmed = text.trim();
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit / 2)}\n[…]\n${trimmed.slice(-limit / 2)}`;
}

/** What the agent said to finish its last turn. */
export function lastReply(items: readonly TranscriptItem[]): string {
  const asked = items.findLastIndex((item) => item.kind === 'user');
  const reply = items.slice(asked + 1).findLast((item) => item.kind === 'assistant' && item.phase !== 'commentary' && !!item.text.trim());
  return reply?.kind === 'assistant' ? reply.text.trim() : '';
}

export class BotJobs {
  private readonly lanes = new Lanes();
  /** Adding, moving and removing worktrees takes locks in the shared repository, so those take turns. */
  private readonly repos = new Lanes();
  /** Jobs being started or written to. They count as working before their session does. */
  private readonly holds = new Set<{ job: string }>();
  /** How often each job was stopped, so a merge that was being prepared meanwhile knows. */
  private readonly stops = new Map<string, number>();
  /** Jobs whose merge GitHub has right now, which is too late to stop. */
  private readonly sending = new Set<string>();
  private readonly finishedTurns = new Map<string, Turn>();
  private readonly prSignatures = new Map<string, string>();
  private readonly polledAt = new Map<string, number>();
  private settleTimer?: NodeJS.Timeout;
  private pollTimer?: NodeJS.Timeout;
  private closed = false;

  constructor(
    private readonly ctx: BotContext,
    /** Saves news for the bot in one step with the change it is news of. */
    private readonly tell: (news: NewEvent | readonly NewEvent[], change?: (draft: BotState) => void) => Promise<void>,
    private readonly onLanded: (botId: string) => void
  ) {}

  private warn(what: string) {
    return (error: unknown) => this.ctx.deps.log('warn', `bots: ${what}: ${errorMessage(error)}`);
  }

  /** Work on one job happens in order; a slow one never holds up another. */
  private lane(id: string, what: string, work: () => Promise<unknown>): void {
    void this.lanes.run(id, async () => { if (!this.closed) await work(); }).catch(this.warn(`${id} ${what}`));
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.settleTimer);
    clearInterval(this.pollTimer);
  }

  // ---- starting -------------------------------------------------------------------------------

  async start(botId: string, input: JobInput, also?: (draft: BotState) => void): Promise<BotJob> {
    if (input.after && this.ctx.findJob(input.after)?.botId !== botId) throw new Error(`There is no job ${input.after} to wait for.`);
    const at = this.ctx.now();
    const { projectRoot, title, brief, effort, after, from, askedIn } = input;
    const plain = !(await gitRoot(projectRoot));
    const job: BotJob = {
      id: newId('job'), botId, title, brief, projectRoot, ...(effort ? { effort } : {}), ...(after ? { after } : {}), ...(from ? { from } : {}), ...(askedIn ? { askedIn } : {}), ...(plain ? { plain } : {}),
      createdAt: at, updatedAt: at, sessionIds: [], extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {}
    };
    await this.ctx.update((draft) => { draft.jobs.push(job); also?.(draft); });
    this.launchReady(botId);
    return job;
  }

  private isHeld(id: string): boolean { return [...this.holds].some(({ job }) => job === id); }

  /** Its place is taken from here on, not only once its session runs. */
  private async holding<T>(job: string, step: () => Promise<T>): Promise<T> {
    const hold = { job };
    this.holds.add(hold);
    try { return await step(); } finally { this.holds.delete(hold); }
  }

  private isWorking(job: BotJob): boolean {
    return this.isHeld(job.id) || this.ctx.sessionsOf(job).some((meta) => !this.ctx.settled(meta));
  }

  private openJobs(botId: string): BotJob[] { return this.ctx.state.jobs.filter((job) => job.botId === botId && !job.ended); }

  /** Whether this job has to wait: for a place among the ones that work at once, or for the one in its folder. */
  private mustWait(job: BotJob): boolean {
    if (this.isWorking(job)) return false;
    if (this.openJobs(job.botId).filter((other) => this.isWorking(other)).length >= MAX_WORKING_JOBS) return true;
    // Without worktrees to keep them apart, jobs in one folder take turns, whichever bot they belong to.
    return !!job.plain && this.ctx.state.jobs.some((other) => other.plain && !other.ended && samePath(other.projectRoot, job.projectRoot) && this.isWorking(other));
  }

  /** Lets waiting jobs work while there is room: follow-ups to open jobs first, then new ones with nothing left to wait for. */
  launchReady(botId: string): void {
    if (this.closed || !this.ctx.state.bots.some((bot) => bot.id === botId && !bot.archived)) return;
    const jobs = this.openJobs(botId);
    for (const job of jobs) {
      if (job.outbox?.length && !job.attention && !this.isWorking(job) && !this.mustWait(job)) this.begin(job.id, 'follow-up', () => this.sendOutbox(job.id));
    }
    for (const job of jobs) {
      if (job.sessionIds.length || job.attention || this.isHeld(job.id)) continue;
      const before = job.after ? this.ctx.findJob(job.after) : undefined;
      if (before && !before.ended) continue;
      if (before?.ended?.outcome === 'dropped') {
        this.lane(job.id, 'wait', () => this.needsUser(job.id, 'start', `“${before.title}”, which it was waiting for, was dropped.`));
        continue;
      }
      if (!this.mustWait(job)) this.begin(job.id, 'launch', () => this.launch(job.id));
    }
  }

  private begin(id: string, what: string, step: () => Promise<void>): void {
    // Not after an error: a job whose trouble can't even be saved would start over at once, again and again.
    void this.holding(id, () => this.lanes.run(id, async () => { if (!this.closed) await step(); })).then(() => this.passOn(id)).catch(this.warn(`${id} ${what}`));
  }

  /** If this job didn't get going after all, its place is free for the next one. */
  private passOn(id: string): void {
    const job = this.ctx.findJob(id);
    if (!job || !this.isWorking(job)) this.launchNext();
  }

  /** A place came free, in this bot's jobs or in a folder another bot's jobs wait for. */
  private launchNext(): void { for (const bot of this.ctx.state.bots) this.launchReady(bot.id); }

  private async launch(id: string): Promise<void> {
    const job = this.ctx.findJob(id);
    if (!job || job.ended || job.sessionIds.length) return;
    try {
      const bot = this.ctx.bot(job.botId);
      if (!(await exists(job.projectRoot))) throw new Error('The project folder is missing.');
      const root = await gitRoot(job.projectRoot);
      const base = root ? await projectBase(root, job.from, true) : null;
      if (root && !base) throw new Error(job.from ? `There is no branch ${job.from} to start from.` : 'This repository has no commits yet.');
      const meta = await this.repos.run(worktreeKey(root ?? job.projectRoot), () => this.ctx.deps.sessions.createForBot({
        title: job.title,
        config: { ...this.config(bot, job), useWorktree: !!root },
        ...(base && base.ref !== 'HEAD' ? { worktreeBase: base.ref } : {})
      }, { botId: bot.id, role: 'job', jobId: id }));
      await this.ctx.editJob(id, (draft) => {
        draft.sessionIds.push(meta.id);
        if (meta.worktreeBranch) draft.worktree = { path: meta.cwd, branch: meta.worktreeBranch, base: base?.sha ?? null };
      });
      this.brief(this.ctx.job(id), meta, job.brief);
    } catch (error) {
      await this.needsUser(id, 'start', `It could not start: ${errorMessage(error)}`);
    }
  }

  /** Another go at a job that could not start: with a new session, or with the one it has. */
  async retryStart(id: string): Promise<void> {
    const job = await this.ctx.editJob(id, (draft) => { delete draft.attention; delete draft.after; return draft; });
    const meta = job && this.ctx.sessionsOf(job)[0];
    if (job && meta && !job.outbox?.length) this.brief(job, meta, job.brief);
    else if (job) this.launchReady(job.botId);
  }

  private config(bot: Bot, job: BotJob) {
    const settings = this.ctx.deps.settings();
    const effort = job.effort ?? bot.effort;
    return {
      harness: bot.harness, ...(bot.model ? { model: bot.model } : {}), ...(effort ? { effort } : {}), projectRoot: job.projectRoot,
      permissionMode: closestPermissionMode(bot.harness, bot.permissionMode), branchPrefix: resolveNewSessionDefaults(settings, job.projectRoot).branchPrefix
    };
  }

  /** The session is already open and shown; only its first turn is still on its way. */
  private brief(job: BotJob, meta: SessionMeta, text: string): void {
    void this.holding(job.id, () => this.send(job, meta, text, 'brief'))
      .catch((error: unknown) => this.needsUser(job.id, 'start', `Its session could not start working: ${errorMessage(error)}`))
      .then(() => this.passOn(job.id)).catch(this.warn(`${job.id} brief`));
  }

  private send(job: BotJob, meta: SessionMeta, text: string, kind: 'brief' | 'message'): Promise<void> {
    const state = this.ctx.deps.sessions.routineState(meta.id);
    if (state === 'missing' || state === 'unsupported') throw new Error('Its session is gone. Drop the job, or start a new one.');
    if (state === 'blocked') throw new Error('Its session is waiting for the user. Ask them to open it from the job’s card.');
    return this.ctx.deps.sessions.deliverBot(meta.id, text, { name: this.ctx.bot(job.botId).name, kind, title: job.title }, state === 'busy' ? 'queue' : 'now');
  }

  /** Another session in the same worktree, such as a fresh reviewer. */
  async addSession(id: string, brief: string, { effort, byUser }: { effort?: EffortLevel; byUser: boolean }): Promise<void> {
    await this.lanes.run(id, async () => {
      const job = this.ctx.job(id);
      if (job.ended || !job.sessionIds.length) throw new Error('That job is not open.');
      if (this.mustWait(job)) throw new Error('Other jobs are already working. Try again when one of them has reported.');
      await this.spend(job, byUser);
      const bot = this.ctx.bot(job.botId);
      const meta = await this.ctx.deps.sessions.createForBot({
        title: `${job.title} · session ${job.sessionIds.length + 1}`, config: { ...this.config(bot, effort ? { ...job, effort } : job), useWorktree: false },
        ...(job.worktree ? { checkoutBranch: job.worktree.branch } : {})
      }, { botId: bot.id, role: 'job', jobId: id });
      await this.ctx.editJob(id, (draft) => {
        draft.sessionIds.push(meta.id);
        if (!byUser) draft.autoTurns++;
      });
      this.brief(this.ctx.job(id), meta, brief);
    });
  }

  // ---- following up ---------------------------------------------------------------------------

  /** The bot may carry a job on by itself only so far. */
  private async spend(job: BotJob, byUser: boolean): Promise<void> {
    if (byUser || job.autoTurns < MAX_AUTO_TURNS && job.checkFailures < MAX_CHECK_FAILURES) return;
    await this.needsUser(job.id, 'limit', job.checkFailures >= MAX_CHECK_FAILURES ? `Its checks failed ${job.checkFailures} times in a row.` : 'It has gone back and forth without finishing.', false);
    throw new Error('This job needs the user now. Tell them where it stands and ask how to go on.');
  }

  /** `byUser`: this turn answers something the user wrote, so it does not count against the bot. */
  async message(id: string, text: string, { effort, byUser }: { effort?: EffortLevel; byUser: boolean }): Promise<string> {
    const job = this.ctx.job(id);
    if (job.ended && job.cleanup?.state !== 'blocked') throw new Error('That job has ended. Start a new one.');
    if (!this.ctx.sessionsOf(job).length) throw new Error('It has not started yet.');
    await this.spend(job, byUser);
    const waits = this.mustWait(job);
    const entry = { text, ...(effort ? { effort } : {}) };
    const deliver = async (): Promise<string> => {
      try {
        // Open again before it hears: a quick turn is over before this returns, and an ended job reports nothing.
        await this.ctx.editJob(id, (draft) => {
          delete draft.ended;
          delete draft.cleanup;
          delete draft.attention;
          if (waits) draft.outbox = [...draft.outbox ?? [], entry];
          if (!byUser) draft.autoTurns++;
        });
        if (waits) return 'Other jobs are working already, so it gets your message as soon as there is room.';
        await this.follow(job, entry);
        return 'Sent. You’ll be told when it reports.';
      } catch (error) {
        const { ended, cleanup, attention } = job;
        await this.ctx.editJob(id, (draft) => { Object.assign(draft, { ...(ended ? { ended } : {}), ...(cleanup ? { cleanup } : {}), ...(attention ? { attention } : {}) }); });
        throw error;
      }
    };
    if (waits) return deliver();
    try { return await this.holding(id, deliver); } finally { this.passOn(id); }
  }

  private async follow(job: BotJob, { text, effort }: { text: string; effort?: EffortLevel }): Promise<void> {
    const [meta] = this.ctx.sessionsOf(job);
    if (!meta) throw new Error('Its session is gone. Drop the job, or start a new one.');
    if (effort && this.ctx.settled(meta)) await this.ctx.deps.sessions.setEffort(meta.id, effort).catch(this.warn(`${job.id} effort`));
    await this.send(job, meta, text, 'message');
  }

  /** Everything that waited, as one message. */
  private async sendOutbox(id: string): Promise<void> {
    const job = this.ctx.findJob(id);
    if (!job?.outbox?.length || job.ended) return;
    const effort = job.outbox.findLast((entry) => entry.effort)?.effort;
    try {
      await this.follow(job, { text: job.outbox.map((entry) => entry.text).join('\n\n'), ...(effort ? { effort } : {}) });
      await this.ctx.editJob(id, (draft) => { delete draft.outbox; });
    } catch (error) {
      await this.needsUser(id, 'start', `It could not be told to carry on: ${errorMessage(error)}`);
    }
  }

  /** Stops its sessions, and a merge that still waits for its checks: nobody would be asked again before it happens. Says whether there was one. */
  async stop(id: string, byUser = false): Promise<boolean> {
    this.stops.set(id, (this.stops.get(id) ?? 0) + 1);
    for (const sessionId of this.ctx.job(id).sessionIds) await this.ctx.deps.sessions.stop(sessionId);
    const job = this.ctx.job(id);
    if (!mergeWaits(job) || this.sending.has(id)) return false;
    await this.tell(byUser ? { botId: job.botId, jobId: id, key: `merge:${id}`, title: `${id} · ${job.title}`, quiet: true, text: 'The user stopped its merge. Don’t ask again until something changed or they say so.' } : [],
      this.ctx.jobChange(id, (draft) => { if (mergeWaits(draft)) delete draft.mergeRequest; }));
    return true;
  }

  /** The user wrote to the bot: every limit it ran into starts over. */
  async userWrote(botId: string): Promise<void> {
    const stuck = (job: BotJob) => job.botId === botId && !job.ended && (job.autoTurns > 0 || job.checkFailures > 0 || job.attention?.kind === 'limit');
    if (!this.ctx.state.jobs.some(stuck)) return;
    await this.ctx.update((draft) => {
      for (const job of draft.jobs.filter(stuck)) {
        job.autoTurns = 0;
        job.checkFailures = 0;
        if (job.attention?.kind === 'limit') delete job.attention;
      }
    });
  }

  private async needsUser(id: string, kind: NonNullable<BotJob['attention']>['kind'], text: string, announce = true): Promise<void> {
    const job = this.ctx.findJob(id);
    if (!job) return;
    await this.tell(announce ? { botId: job.botId, jobId: id, key: `attention:${id}`, title: `${id} · ${job.title}`, text: `This job needs the user. ${text}` } : [],
      this.ctx.jobChange(id, (draft) => { draft.attention = { kind, text, at: this.ctx.now() }; }));
  }

  onTurn(sessionId: string, turn: Turn): void {
    this.finishedTurns.set(sessionId, turn);
    this.settleSoon();
  }

  /** A queued message or background work often follows a turn directly; wait for the real end. */
  private settleSoon(wait = this.ctx.waits.settleMs): void {
    if (this.settleTimer || this.closed) return;
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined;
      for (const [sessionId, turn] of this.finishedTurns) {
        const meta = this.ctx.deps.sessions.get(sessionId);
        const jobId = meta?.bot?.role === 'job' ? meta.bot.jobId : undefined;
        if (meta && jobId && !this.ctx.settled(meta)) continue;
        this.finishedTurns.delete(sessionId);
        if (meta && jobId) this.lane(jobId, 'turn', () => this.turnEnded(jobId, meta, turn));
      }
      if (this.finishedTurns.size) this.settleSoon(wait * 3);
    }, wait);
    this.settleTimer.unref?.();
  }

  private async turnEnded(id: string, meta: SessionMeta, turn: Turn): Promise<void> {
    const job = this.ctx.findJob(id);
    if (!job || job.seenTurns[meta.id] === turn.id) return;
    const heard = this.ctx.jobChange(id, (draft) => {
      draft.seenTurns[meta.id] = turn.id;
      // It works after all.
      if (draft.attention?.kind === 'start') delete draft.attention;
    });
    if (!job.ended) {
      await this.traceWorktrees(id);
      await this.syncPr(id);
    }
    const current = this.ctx.findJob(id);
    if (!current || current.ended) { await this.ctx.update(heard); return; }
    const reply = shorten(lastReply(await this.ctx.deps.sessions.transcript(meta.id)), 6000);
    const which = meta.id === current.sessionIds[0] ? 'Its session' : `Session ${current.sessionIds.indexOf(meta.id) + 1}`;
    const how = turn.status === 'completed' ? 'finished a turn' : turn.status === 'failed' ? `stopped with an error: ${turn.error ?? 'unknown'}` : 'was stopped';
    await this.tell({
      botId: job.botId, jobId: id, key: `turn:${meta.id}`, title: `${id} · ${job.title}`, ...(turn.status === 'interrupted' ? { quiet: true } : {}),
      text: `${which} ${how}.${current.pr?.state === 'open' ? ` Pull request ${current.pr.url}, checks ${current.pr.checks}.` : ''}${reply ? `\nIts reply:\n${reply}` : ''}`
    }, heard);
    this.launchNext();
  }

  // ---- worktrees agents make themselves -------------------------------------------------------

  /** Ties a new worktree to this job only when the job's own transcript names it. */
  private async traceWorktrees(id: string): Promise<void> {
    const job = this.ctx.findJob(id);
    const root = job?.worktree && await gitRoot(job.projectRoot);
    if (!job?.worktree || !root) return;
    const entries = await listWorktrees(root) ?? [];
    const { deps, state } = this.ctx;
    const known = new Set([
      ...state.jobs.flatMap((other) => [...(other.worktree ? [other.worktree.path] : []), ...other.extras.map((extra) => extra.path)]),
      ...deps.sessions.list().filter((meta) => !meta.archived).map((meta) => meta.cwd)
    ].map((place) => worktreeKey(place)));
    const fresh: WorktreeEntry[] = [];
    for (const entry of entries) {
      if (known.has(worktreeKey(entry.path)) || entry.branch === job.worktree.branch) continue;
      const at = await registeredAt(entry.path);
      if (at !== undefined && at >= job.createdAt - 1000) fresh.push(entry);
    }
    if (!fresh.length) return;
    const said = (await Promise.all(job.sessionIds.map((sessionId) => deps.sessions.transcript(sessionId)))).flat()
      .map((item) => item.kind === 'tool' ? JSON.stringify([item.input, item.summary, item.output]) : item.kind === 'assistant' ? item.text : '')
      .join('\n').replace(/\\\\/g, '/').replace(/\\/g, '/').toLowerCase();
    const names = (name: string) => name.length > 3 && new RegExp(`(^|[^\\w.-])${name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`).test(said);
    const own = fresh.filter((entry) => names(path.basename(entry.path)) || !!entry.branch && names(entry.branch));
    if (own.length) await this.ctx.editJob(id, (draft) => { draft.extras.push(...own.map((entry) => ({ path: entry.path, branch: entry.branch ?? '' }))); });
  }

  // ---- the pull request -----------------------------------------------------------------------

  /** A branch name can be reused, so a pull request counts only if it carries this job's own commits. */
  private async belongs(job: BotJob, facts: PrFacts): Promise<boolean> {
    if (job.pr?.url === facts.url) return true;
    const root = job.projectRoot;
    if (!job.worktree || !facts.head) return false;
    const tip = (await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${job.worktree.branch}`])).stdout.trim();
    const start = job.worktree.base ?? (await git(root, ['merge-base', tip || 'HEAD', (await projectBase(root, job.from))?.sha ?? 'HEAD'])).stdout.trim();
    if (!tip || !start || await isAncestor(root, facts.head, start)) return false;
    return facts.head === tip || await isAncestor(root, facts.head, tip) || await isAncestor(root, tip, facts.head);
  }

  private async findPr(job: BotJob): Promise<PrFacts | undefined> {
    if (!job.worktree) return;
    const targets = [
      { root: job.projectRoot, branch: job.worktree.branch },
      ...this.ctx.sessionsOf(job).flatMap((meta) => meta.pullRequest ? [{ url: meta.pullRequest.url }] : []),
      ...(job.pr ? [{ url: job.pr.url }] : [])
    ];
    for (const target of targets) {
      const facts = await this.ctx.deps.github.facts(target);
      if (facts && await this.belongs(job, facts)) return facts;
    }
    return undefined;
  }

  /** Comments the job wrote itself come from the user's own GitHub account; its transcript tells them apart. */
  private async newComments(job: BotJob, facts: PrFacts): Promise<string[]> {
    const fresh = facts.comments.slice(job.seenReview?.comments ?? 0).flatMap(({ author = 'Someone', body }) => body?.trim() ? [{ author, body: body.trim() }] : []);
    if (!fresh.length) return [];
    const own = (await Promise.all(job.sessionIds.map((id) => this.ctx.deps.sessions.transcript(id)))).flat()
      .flatMap((item) => item.kind === 'tool' ? [JSON.stringify(item.input ?? '')] : []).join('\n');
    return fresh.filter(({ body }) => !own.includes(JSON.stringify(body.slice(0, 60)).slice(1, -1))).map(({ author, body }) => `${author}: ${shorten(body, 1500)}`);
  }

  private async syncPr(id: string): Promise<void> {
    const job = this.ctx.findJob(id);
    if (!job?.worktree || job.ended) return;
    this.polledAt.set(id, this.ctx.now());
    const facts = await this.findPr(job);
    if (!facts) return;
    const before = job.pr?.url === facts.url ? job.pr : undefined;
    const now = this.ctx.now();
    const next: BotJobPr = {
      url: facts.url, number: facts.number, state: facts.state, ...(facts.head ? { head: facts.head } : {}), ...(facts.base ? { base: facts.base } : {}), checks: facts.checks, merge: facts.merge,
      openedAt: before?.openedAt ?? now, headAt: before && before.head === facts.head ? before.headAt ?? now : now
    };
    const open = next.state === 'open';
    const moved = !!before && before.head !== next.head;
    const failed = open && next.checks === 'failed' && (before?.checks !== 'failed' || moved);
    const passed = open && next.checks === 'passed' && (before?.checks !== 'passed' || moved);
    const comments = open ? await this.newComments(job, facts) : [];
    const changesAsked = open && facts.decision === 'CHANGES_REQUESTED' && job.seenReview?.decision !== facts.decision;
    const outdated = !!job.mergeRequest && open && job.mergeRequest.head !== next.head;
    const failures = failed ? job.checkFailures + 1 : passed ? 0 : job.checkFailures;
    const stuck = failed && failures >= MAX_CHECK_FAILURES;

    const news: NewEvent[] = [];
    const say = (key: string, text: string) => news.push({ botId: job.botId, jobId: id, key: `${key}:${id}`, title: `${id} · ${job.title}`, text });
    if (failed) say('checks', `Checks failed on ${next.url} at ${next.head?.slice(0, 8)}.${stuck ? ` That is ${failures} times in a row: stop and tell the user.` : ''}`);
    if (comments.length || changesAsked) say('review', `${changesAsked ? 'Changes were requested' : count(comments.length, 'new comment')} on ${next.url}.${comments.length ? `\n${comments.join('\n\n')}` : ''}`);
    if (facts.conflicts && open && (moved || !before)) say('conflicts', `${next.url} conflicts with ${next.base}.`);
    if (outdated) say('checks', `${next.url} has new commits since you asked to merge it. Look at them and ask again.`);
    else if (passed && !job.mergeRequest) say('checks', `Checks passed on ${next.url}.`);
    const change = this.ctx.jobChange(id, (draft) => {
      draft.pr = next;
      draft.checkFailures = failures;
      draft.seenReview = { comments: facts.comments.length, ...(facts.decision ? { decision: facts.decision } : {}) };
      if (outdated || failed || !open) delete draft.mergeRequest;
      if (stuck) draft.attention = { kind: 'limit', text: `Its checks failed ${failures} times in a row.`, at: now };
    });
    if (news.length) await this.tell(news, change);
    else await this.ctx.update(change);
    if (outdated || failed || !open) await this.settleCard(job, next.state === 'merged' ? 'merged' : 'dismissed');
    if (!open) await this.followGitHub(id, next.state);
    else if (this.ctx.job(id).mergeRequest) await this.tryMerge(id);
  }

  /** Merged or closed on GitHub, by anyone. A session still at work finishes its turn first. */
  private async followGitHub(id: string, state: BotJobPr['state']): Promise<void> {
    const job = this.ctx.job(id);
    if (this.ctx.sessionsOf(job).some((meta) => !this.ctx.settled(meta))) return;
    if (state === 'merged') {
      await this.ctx.editJob(id, (draft) => { draft.mergedBy ??= 'you'; });
      await this.end(id, 'landed', `Pull request ${job.pr?.number} was merged.`);
    } else await this.end(id, 'dropped', `Pull request ${job.pr?.number} was closed without merging.`);
  }

  // ---- merging --------------------------------------------------------------------------------

  /** The bot judged the current head ready. Whether that is enough to merge is not the bot's call. */
  requestMerge(id: string, summary: string, allowedBy?: string): Promise<string> {
    return this.lanes.run(id, async () => {
      await this.syncPr(id);
      const job = this.ctx.job(id);
      if (job.ended) return `It already ended: ${job.ended.summary}`;
      if (job.pr?.state !== 'open' || !job.pr.head || !job.pr.base) throw new Error('It has no open pull request.');
      if (job.pr.checks === 'failed') throw new Error('Its checks failed. Fix them first.');
      if (job.mergeRequest?.head === job.pr.head && job.mergeRequest.cardId && !allowedBy) return 'The user was already asked about this commit.';
      const { head, base } = job.pr;
      const { at = this.ctx.now(), cardId } = job.mergeRequest?.head === head ? job.mergeRequest : {};
      await this.ctx.editJob(id, (draft) => { draft.mergeRequest = { head, base, summary, at, ...(allowedBy ? { allowedBy } : {}), ...(cardId ? { cardId } : {}) }; });
      return this.tryMerge(id, true);
    });
  }

  /** What the user typed about merging this job, as it stands now. */
  private async words(job: BotJob): Promise<MergeWords> {
    const chat = this.ctx.bot(job.botId).chatSessionId;
    const items = chat && this.ctx.deps.sessions.get(chat) ? await this.ctx.deps.sessions.transcript(chat) : [];
    return mergeWords(items, job, this.ctx.state.jobs);
  }

  async mayMerge(id: string, quote: string): Promise<boolean> { return allows(await this.words(this.ctx.job(id)), quote); }

  /** Whether the app may merge this without a click. Nothing here waits for anything, so what it says still holds when the merge goes out. */
  private leave(id: string, words: MergeWords, { again, stops }: { again: boolean; stops: number | undefined }): 'merge' | 'ask' | 'refused' | 'unread' | 'stopped' {
    const { botId, mergeRequest: request } = this.ctx.job(id);
    if (!request || this.stops.get(id) !== stops) return 'stopped';
    if (words.refused) return 'refused';
    const bot = this.ctx.bot(botId);
    if (bot.merge !== 'auto' && !(request.allowedBy && allows(words, request.allowedBy))) return 'ask';
    // They may be taking it back right now, in words that only the bot understands.
    const talk = bot.chatSessionId && this.ctx.deps.sessions.get(bot.chatSessionId);
    return talk && (again ? talk.queued : !this.ctx.settled(talk)) ? 'unread' : 'merge';
  }

  /** `again`: the bot just asked for it, so a card that is already up doesn't stop the user's own words from counting. */
  private async tryMerge(id: string, again = false): Promise<string> {
    const job = this.ctx.job(id);
    const { pr, mergeRequest: request } = job;
    if (!pr || !request || pr.head !== request.head) return 'The pull request changed. Look at it and ask again.';
    if (pr.checks === 'running' || pr.checks === 'unknown') return 'Its checks are still running. The app carries on when they pass, and tells you if they don’t.';
    if (request.cardId && !again) return 'The user was already asked about this commit.';
    const since = { again, stops: this.stops.get(id) };
    // Read again every time: they may have changed their mind while the checks ran.
    let leave = this.leave(id, await this.words(job), since);
    let failure: string | undefined;
    if (leave === 'merge') {
      if (pr.checks === 'none' && this.ctx.now() - (pr.headAt ?? 0) < CHECKS_APPEAR_MS) return 'Its checks may not have started yet. The app looks again in a moment, and tells you how it goes.';
      const ready = await this.readyMerge(request.head, request.base, pr.url);
      // And once more now that GitHub has answered, which can take a while.
      leave = this.leave(id, await this.words(job), since);
      if (leave === 'merge') {
        failure = typeof ready === 'string' ? ready : await this.sendMerge(id, ready);
        if (!failure) {
          await this.confirmMerged(id, 'bot');
          return 'Merged.';
        }
      }
    }
    if (leave === 'stopped') return 'The job was stopped, so it isn’t merged. Ask again only once the user wants it.';
    if (leave === 'unread') return 'The user wrote something you haven’t read yet. End your turn and read it; the merge waits until then.';
    const reason = failure ? `It could not be merged for you: ${failure}` : leave === 'refused' ? 'You said not to merge it yet.' : 'This bot is set to always ask.';
    if (request.cardId) return `${reason} The user still has the card for it.`;
    const bot = this.ctx.bot(job.botId);
    const chat = bot.chatSessionId;
    if (!chat) throw new Error('The bot’s conversation is gone.');
    const card: MergeCard = { url: pr.url, head: request.head, base: request.base, summary: request.summary, reason, sessionId: chat, source: 'tool' };
    const cardId = this.ctx.deps.sessions.postCard(chat, { text: `Merge requested: ${pr.url} — ${request.summary}`, mergeRequest: card });
    await this.ctx.editJob(id, (draft) => { if (draft.mergeRequest) draft.mergeRequest.cardId = cardId; });
    this.ctx.deps.notify(chat, bot.name, `Ready to merge: ${job.title}`, 'approval');
    return 'The user was asked, with a card in this chat. Don’t ask again; you’ll be told what they decide.';
  }

  /** `job` as it was when it asked. A card nobody can act on any more says so, instead of failing when it is clicked. */
  private async settleCard({ botId, mergeRequest }: BotJob, outcome: 'merged' | 'dismissed'): Promise<void> {
    const chat = this.ctx.bot(botId).chatSessionId;
    if (!chat || !mergeRequest?.cardId || !this.ctx.deps.sessions.get(chat)) return;
    const card = (await this.ctx.deps.sessions.transcript(chat)).find((item) => item.id === mergeRequest.cardId);
    if (card?.kind === 'info' && card.mergeRequest && !card.mergeRequest.outcome) this.ctx.deps.sessions.resolveMergeCard(chat, card, outcome);
  }

  /** What to send to merge the exact commit that was judged, or why that can't be. */
  private async readyMerge(head: string, base: string, url: string): Promise<GitMergeRequest | string> {
    const preview = await this.ctx.deps.github.preview(url);
    if ('error' in preview) return preview.error;
    if (preview.warning) return preview.warning;
    if (preview.hasHooks) return 'This branch has merge hooks.';
    if (preview.head !== head || preview.base !== base) return 'It changed after it was checked.';
    const method = preview.drafts.SQUASH ? 'SQUASH' as const : 'MERGE' as const;
    const draft = preview.drafts[method];
    return draft ? { url, head, base, method, ...draft } : 'GitHub offers no merge method for it.';
  }

  private async sendMerge(id: string, request: GitMergeRequest): Promise<string | undefined> {
    this.sending.add(id);
    try {
      const result = await this.ctx.deps.github.merge(request);
      return result.ok ? undefined : result.output ?? 'GitHub did not confirm the merge.';
    } finally { this.sending.delete(id); }
  }

  /** GitHub confirmed the merge itself; its lists can still say "open" for a moment. */
  private async confirmMerged(id: string, by: 'you' | 'bot'): Promise<void> {
    const asked = this.ctx.job(id);
    await this.ctx.editJob(id, (draft) => {
      draft.mergedBy = by;
      delete draft.mergeRequest;
      if (draft.pr) draft.pr.state = 'merged';
    });
    await this.settleCard(asked, 'merged');
    await this.followGitHub(id, 'merged');
  }

  /** The user answered a merge card in the bot's conversation. A card settled for them has no open request behind it. */
  onMergeCard(cardId: string, card: MergeCard): void {
    const job = this.ctx.state.jobs.find((entry) => !entry.ended && entry.mergeRequest?.cardId === cardId);
    if (!job || !card.outcome) return;
    if (card.outcome === 'merged') {
      this.lane(job.id, 'merge', () => this.confirmMerged(job.id, 'you'));
      return;
    }
    this.lane(job.id, 'merge', async () => {
      await this.tell({ botId: job.botId, jobId: job.id, key: `merge:${job.id}`, title: `${job.id} · ${job.title}`, quiet: true, text: 'The user dismissed the merge request. Don’t ask again until something changed or they say so.' },
        this.ctx.jobChange(job.id, (draft) => { draft.sentBack++; delete draft.mergeRequest; }));
    });
  }

  // ---- ending and cleaning up -----------------------------------------------------------------

  /** The bot says a job is over; this checks that it is. */
  finish(id: string, outcome: 'done' | 'dropped', summary: string, byUser: boolean): Promise<string> {
    return this.lanes.run(id, async () => {
      if (outcome === 'dropped') return this.drop(id, summary, byUser);
      const busy = this.ctx.sessionsOf(this.ctx.job(id)).some((meta) => !this.ctx.settled(meta));
      if (busy) throw new Error('It is still working. Wait for its update, or stop it.');
      await this.syncPr(id);
      const job = this.ctx.job(id);
      if (job.ended && job.cleanup?.state !== 'blocked') return `It already ended: ${job.ended.summary}`;
      if (job.pr?.state === 'open') throw new Error('Its pull request is still open. Use request_merge, or drop the job.');
      return this.end(id, await this.changedAnything(job) ? 'landed' : 'finished', summary);
    });
  }

  private async changedAnything(job: BotJob): Promise<boolean> {
    if (!job.worktree) return false;
    const tip = (await git(job.projectRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${job.worktree.branch}`])).stdout.trim();
    return !!tip && tip !== job.worktree.base;
  }

  private async drop(id: string, summary: string, byUser: boolean): Promise<string> {
    const job = this.ctx.job(id);
    if (!byUser && (job.pr || await this.changedAnything(job) || job.worktree && (await checkoutState(job.worktree.path)).changed?.length)) {
      throw new Error('It has work in it, so only the user can drop it. Ask them.');
    }
    await this.stop(id);
    const done = await this.end(id, 'dropped', summary);
    return job.pr?.state === 'open' ? `${done} Its pull request is still open on GitHub: ${job.pr.url}` : done;
  }

  private async end(id: string, outcome: BotJobOutcome, summary: string): Promise<string> {
    const at = this.ctx.now();
    const asked = this.ctx.job(id);
    await this.ctx.editJob(id, (draft) => {
      draft.ended = { outcome, summary, at };
      draft.cleanup = { state: 'pending', at };
      delete draft.attention;
      delete draft.mergeRequest;
    });
    await this.settleCard(asked, 'dismissed');
    return this.cleanUp(id);
  }

  /** Safe to repeat from the start: every step looks at what is still there. */
  private async cleanUp(id: string): Promise<string> {
    const job = this.ctx.job(id);
    let message: string;
    let cleanup: NonNullable<BotJob['cleanup']>;
    try {
      await this.tidy(job);
      const kept = this.ctx.state.restore.some((point) => point.jobId === id);
      cleanup = { state: 'done', at: this.ctx.now() };
      message = `${job.ended?.summary ?? ''} ${job.worktree ? 'Its sessions, worktree and local branch are cleaned up.' : 'Its session is filed away.'}${kept ? ' A restore point is kept for 30 days.' : ''}`.trim();
    } catch (error) {
      const reason = errorMessage(error);
      cleanup = { state: 'blocked', reason, at: this.ctx.now() };
      message = `The job ended, but nothing was removed: ${reason}`;
    }
    await this.tell({ botId: job.botId, jobId: id, key: `end:${id}`, title: `${id} · ${job.title}`, text: message }, this.ctx.jobChange(id, (draft) => { draft.cleanup = cleanup; }));
    if (job.ended?.outcome === 'landed') this.onLanded(job.botId);
    this.launchNext();
    return message;
  }

  retryCleanup(id: string): Promise<string> {
    return this.lanes.run(id, async () => {
      if (this.ctx.job(id).cleanup?.state !== 'blocked') throw new Error('Nothing is waiting to be cleaned up.');
      await this.ctx.editJob(id, (draft) => { draft.cleanup = { state: 'pending', at: this.ctx.now() }; });
      return this.cleanUp(id);
    });
  }

  /** Someone else working in a job's folder keeps it, such as a session the user forked from it. */
  private async assertUnshared(job: BotJob, places: readonly string[]): Promise<void> {
    const guest = (await this.ctx.liveSessions()).find((meta) => !(meta.bot?.role === 'job' && meta.bot.jobId === job.id) && places.some((place) => isWithin(place, meta.cwd, { allowRoot: true })));
    if (guest) throw new Error(`Another session${guest.title ? `, “${guest.title}”,` : ''} is using its worktree. Archive that session first.`);
  }

  private async tidy(job: BotJob): Promise<void> {
    const { deps } = this.ctx;
    const sessions = this.ctx.sessionsOf(job).filter((meta) => !meta.archived);
    for (const meta of sessions) await deps.sessions.stop(meta.id);
    const archive = async () => { for (const meta of sessions) await deps.sessions.archiveForBot(meta.id); };
    const root = job.worktree && await gitRoot(job.projectRoot);
    if (!job.worktree || !root) return archive();
    const dropped = job.ended?.outcome === 'dropped';
    const entries = await listWorktrees(root);
    if (!entries) throw new Error('Git could not list this project’s worktrees.');
    const { worktree } = job;
    const base = await projectBase(root, job.pr?.base ?? job.from, true) ?? await projectBase(root);
    const landed = new LandedChanges(root);
    const holds = async (head: string): Promise<boolean> => {
      if (!base || head === worktree.base) return true;
      if (job.pr?.state === 'merged' && job.pr.head) {
        // GitHub may have added commits to the branch, such as "Update branch"; ask for them once.
        if ((await git(root, ['cat-file', '-e', `${job.pr.head}^{commit}`])).code !== 0) await git(root, ['fetch', '--quiet', '--no-tags', 'origin', `refs/pull/${job.pr.number}/head`], 30_000);
        if (head === job.pr.head || await isAncestor(root, head, job.pr.head)) return true;
      }
      return landed.contains(head, base.sha);
    };
    const tipOf = async (branch: string) => (await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).stdout.trim();

    // Where it was, or where an interrupted cleanup had moved it.
    const at = (place: string) => entries.find((entry) => samePath(entry.path, place))
      ?? entries.find((entry) => path.basename(entry.path) === path.basename(place) && job.moved?.some((dir) => samePath(dir, entry.path)));
    const main = at(worktree.path) ?? entries.find((entry) => entry.branch === worktree.branch);
    const places = [
      { path: main?.path, branch: worktree.branch, entry: main, own: true },
      ...job.extras.map((extra) => ({ path: extra.path, branch: extra.branch, entry: at(extra.path), own: false }))
    ];
    const folders = places.flatMap(({ entry }) => entry ? [entry.path] : []);
    await this.assertUnshared(job, folders);
    // Look at everything before touching anything: a half-cleaned job would be harder to settle.
    const plan: CleanupStep[] = [];
    for (const { path: place, branch, entry, own } of places) {
      const names = [...new Set([branch, entry?.branch ?? ''])].filter(Boolean);
      const branches = (await Promise.all(names.map(async (name): Promise<Tip> => ({ name, head: await tipOf(name) })))).filter(({ head }) => head);
      const head = entry?.head || branches[0]?.head;
      if (!head) continue; // Already gone.
      // One whose deletion had started was looked at, and saved, before that.
      const folderAt = entry?.path ?? place;
      const state = folderAt && entry && !await isHalfRemoved(folderAt) && await exists(folderAt) ? await checkoutState(folderAt) : undefined;
      const folder = path.basename(place ?? '');
      if (state && !state.changed) throw new Error(`Git could not check ${folder}.`);
      if (state?.midOperation) throw new Error(`A rebase or merge is unfinished in ${folder}.`);
      const changed = state?.changed ?? [];
      if (changed.length && !dropped) throw new Error(`${count(changed.length, 'uncommitted file')} in ${folder}: ${some(changed)}.`);
      // The checkout and every branch, each saved under its own name if its commits are nowhere else.
      const tips = [{ name: entry?.branch || branch || `restored/${head.slice(0, 8)}`, head }, ...branches];
      const keep: Tip[] = [];
      for (const [index, tip] of tips.entries()) {
        if (keep.some((other) => other.head === tip.head)) continue;
        const spare = await holds(tip.head);
        if (!spare && own && !dropped) {
          const ahead = Number((await git(root, ['rev-list', '--count', `${base?.sha}..${tip.head}`])).stdout.trim()) || 1;
          throw new Error(`${count(ahead, 'commit')} on ${tip.name} never landed on ${base?.name}.`);
        }
        // Uncommitted files are saved on top of the commit they belong to.
        if (!spare || index === 0 && changed.length) keep.push(tip);
      }
      plan.push({ ...(entry ? { path: entry.path } : {}), head, changed, branches, keep });
    }
    await archive();
    if (plan.length) await deps.endProcesses?.(job.sessionIds);
    await this.repos.run(worktreeKey(root), async () => {
      await this.assertUnshared(job, folders);
      await this.takeDown(job, root, plan);
    });
  }

  private async takeDown(job: BotJob, root: string, plan: readonly CleanupStep[]): Promise<void> {
    for (const step of plan) {
      let tree: string | undefined;
      for (const [index, tip] of step.keep.entries()) {
        const files = index === 0 && tip.head === step.head && step.path && step.changed.length ? { checkout: step.path, changed: step.changed } : {};
        tree = (await this.keep(job, root, tip, files)) ?? tree;
      }
      if (step.path) await removeCheckout(root, step.path, {
        head: step.head, ...(tree ? { tree } : {}), moving: (dir) => this.ctx.editJob(job.id, (draft) => { draft.moved = [...draft.moved ?? [], dir]; })
      });
      for (const { name, head } of step.branches) await deleteBranch(root, name, head);
    }
  }

  /** Saves a restore point before anything goes, unless an earlier try saved this very state. */
  private async keep(job: BotJob, root: string, tip: Tip, files: { checkout?: string; changed?: readonly string[] }): Promise<string | undefined> {
    const at = async (what: string) => (await git(root, ['rev-parse', '--verify', '--quiet', what])).stdout.trim();
    const known = this.ctx.state.restore.filter((point) => point.jobId === job.id);
    if (!files.checkout) {
      for (const point of known) if (point.sha === tip.head || point.uncommitted && await at(`${point.sha}^`) === tip.head) return undefined;
    }
    const saved = await saveRestorePoint({ root, head: tip.head, branch: tip.name, label: job.title, jobId: job.id, ...files, now: this.ctx.now() });
    const same: BotRestorePoint[] = [];
    for (const point of known) if (saved.tree && point.uncommitted && await at(`${point.sha}^`) === tip.head && await at(`${point.sha}^{tree}`) === saved.tree) same.push(point);
    await this.ctx.update((draft) => { draft.restore = [...draft.restore.filter((point) => !same.some((old) => old.id === point.id)), saved.point]; });
    for (const point of same) await dropRestorePoint(point);
    return saved.tree;
  }

  // ---- keeping up -----------------------------------------------------------------------------

  /** The session list changed: a job's pull request may have, too. */
  onSessionsChanged(): void {
    if (this.finishedTurns.size) this.settleSoon();
    for (const job of this.ctx.state.jobs) {
      if (job.ended || !job.worktree) continue;
      for (const meta of this.ctx.sessionsOf(job)) {
        const { url, head, checks, merge } = meta.pullRequest ?? {};
        const signature = JSON.stringify([meta.status === 'merged', url, head, checks, merge]);
        const before = this.prSignatures.get(meta.id);
        this.prSignatures.set(meta.id, signature);
        if (before !== undefined && before !== signature) this.lane(job.id, 'pull request', () => this.syncPr(job.id));
      }
    }
  }

  /** Reviews and merges happen on GitHub, where no session sees them. */
  poll(): void {
    for (const job of this.ctx.state.jobs) {
      if (job.ended || job.pr?.state !== 'open') continue;
      const every = job.pr.checks === 'running' || job.mergeRequest ? this.ctx.waits.pollMs : this.ctx.waits.pollMs * 5;
      if (this.ctx.now() - (this.polledAt.get(job.id) ?? 0) >= every) this.lane(job.id, 'poll', () => this.syncPr(job.id));
    }
  }

  /** After a restart: finish what was cut off and find out what happened meanwhile. */
  async recover(): Promise<void> {
    const { deps, state } = this.ctx;
    // A session opened just before a crash knows its job, even if the job never heard of it.
    const orphans = deps.sessions.list().filter((meta) => meta.bot?.role === 'job' && !meta.archived && !this.ctx.findJob(meta.bot.jobId)?.sessionIds.includes(meta.id));
    if (orphans.length) {
      await this.ctx.update((draft) => {
        for (const meta of orphans) {
          const job = meta.bot?.role === 'job' ? draft.jobs.find((entry) => meta.bot?.role === 'job' && entry.id === meta.bot.jobId) : undefined;
          if (!job || job.ended) continue;
          job.sessionIds.push(meta.id);
          if (!job.worktree && meta.worktreeBranch) job.worktree = { path: meta.cwd, branch: meta.worktreeBranch, base: null };
        }
      });
    }
    for (const job of state.jobs.filter(isOpenJob)) {
      if (job.ended) {
        if (job.cleanup?.state === 'pending') this.lane(job.id, 'cleanup', () => this.cleanUp(job.id));
        continue;
      }
      this.lane(job.id, 'recovery', () => this.catchUp(job.id));
    }
    for (const bot of state.bots) this.launchReady(bot.id);
    this.pollTimer = setInterval(() => this.poll(), this.ctx.waits.pollMs);
    this.pollTimer.unref?.();
  }

  private async catchUp(id: string): Promise<void> {
    const job = this.ctx.job(id);
    for (const meta of this.ctx.sessionsOf(job)) {
      const items = await this.ctx.deps.sessions.transcript(meta.id);
      const turn = items.findLast((item) => item.kind === 'turn');
      const asked = items.findLast((item) => item.kind === 'user');
      const cutOff = !!asked && (!turn || turn.ts < asked.ts);
      if (cutOff) {
        await this.tell({ botId: job.botId, jobId: id, key: `turn:${meta.id}`, title: `${id} · ${job.title}`, text: 'Vocs Code closed while its session was working, so that turn never finished. Message the job to carry on, or ask the user.' });
      } else if (turn?.kind === 'turn' && job.seenTurns[meta.id] !== turn.id) await this.turnEnded(id, meta, turn);
      else if (!asked) this.brief(job, meta, job.brief);
    }
    await this.syncPr(id);
  }
}
