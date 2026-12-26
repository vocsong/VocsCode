/**
 * Runs jobs from request to cleanup. The bot and the user say what should happen; what is finished,
 * landed or safe to remove is decided here, from sessions, Git and GitHub.
 */
import path from 'node:path';
import {
  isOpenJob, MAX_AUTO_TURNS, MAX_CHECK_FAILURES, MAX_WORKING_JOBS, type Bot, type BotJob, type BotJobOutcome, type BotJobPr
} from '../../shared/bots';
import { closestPermissionMode } from '../../shared/harness-meta';
import { resolveNewSessionDefaults } from '../../shared/session-defaults';
import type { EffortLevel, MergeCard, SessionMeta, TranscriptItem } from '../../shared/types';
import { git, gitRoot } from '../git/exec';
import type { PrFacts } from '../git/github';
import { errorMessage } from '../util/async';
import { exists } from '../util/fs';
import { samePath } from '../util/paths';
import { Lanes, newId, type BotContext, type NewEvent } from './context';
import {
  checkoutState, deleteBranch, isAncestor, LandedChanges, listWorktrees, projectBase, registeredAt, removeCheckout, saveRestorePoint, worktreeKey, type WorktreeEntry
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
}

/** One checkout and its branches, looked at and cleared to go. */
interface CleanupStep {
  path?: string;
  branches: { name: string; head: string }[];
  head: string;
  changed: string[];
  /** It holds something that is nowhere else. */
  keep: boolean;
  branch: string;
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
  private readonly launching = new Set<string>();
  private readonly finishedTurns = new Map<string, Turn>();
  private readonly prSignatures = new Map<string, string>();
  private readonly polledAt = new Map<string, number>();
  private settleTimer?: NodeJS.Timeout;
  private pollTimer?: NodeJS.Timeout;
  private closed = false;

  constructor(
    private readonly ctx: BotContext,
    private readonly tell: (event: NewEvent) => Promise<void>,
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

  async start(botId: string, input: JobInput): Promise<BotJob> {
    if (input.after && this.ctx.findJob(input.after)?.botId !== botId) throw new Error(`There is no job ${input.after} to wait for.`);
    const at = this.ctx.now();
    const { projectRoot, title, brief, effort, after, from } = input;
    const job: BotJob = {
      id: newId('job'), botId, title, brief, projectRoot, ...(effort ? { effort } : {}), ...(after ? { after } : {}), ...(from ? { from } : {}),
      createdAt: at, updatedAt: at, sessionIds: [], extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {}
    };
    await this.ctx.update((draft) => { draft.jobs.push(job); });
    this.launchReady(botId);
    return job;
  }

  /** Opens sessions for queued jobs while there is room and nothing they wait for. */
  launchReady(botId: string): void {
    const { state } = this.ctx;
    if (this.closed || !state.bots.some((bot) => bot.id === botId && !bot.archived)) return;
    const jobs = state.jobs.filter((job) => job.botId === botId && !job.ended);
    let working = jobs.filter((job) => this.launching.has(job.id) || this.ctx.sessionsOf(job).some((meta) => !this.ctx.settled(meta))).length;
    for (const job of jobs) {
      if (job.sessionIds.length || job.attention || this.launching.has(job.id)) continue;
      const before = job.after ? this.ctx.findJob(job.after) : undefined;
      if (before && !before.ended) continue;
      if (before?.ended?.outcome === 'dropped') {
        this.lane(job.id, 'wait', () => this.needsUser(job.id, 'start', `“${before.title}”, which it was waiting for, was dropped.`));
        continue;
      }
      if (working >= MAX_WORKING_JOBS) return;
      working++;
      this.launching.add(job.id);
      this.lane(job.id, 'launch', () => this.launch(job.id).finally(() => this.launching.delete(job.id)));
    }
  }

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
    if (job && meta) this.brief(job, meta, job.brief);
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
    void this.send(job, meta, text, 'brief').catch((error: unknown) => this.needsUser(job.id, 'start', `Its session could not start working: ${errorMessage(error)}`)).catch(this.warn(`${job.id} brief`));
  }

  private send(job: BotJob, meta: SessionMeta, text: string, kind: 'brief' | 'message'): Promise<void> {
    const state = this.ctx.deps.sessions.routineState(meta.id);
    if (state === 'missing' || state === 'unsupported') throw new Error('Its session is gone. Drop the job, or start a new one.');
    if (state === 'blocked') throw new Error('Its session is waiting for the user. Ask them to open it from the job’s card.');
    return this.ctx.deps.sessions.deliverBot(meta.id, text, { name: this.ctx.bot(job.botId).name, kind, title: job.title }, state === 'busy' ? 'queue' : 'now');
  }

  /** Another session in the same worktree, such as a fresh reviewer. */
  async addSession(id: string, brief: string, effort?: EffortLevel): Promise<void> {
    await this.lanes.run(id, async () => {
      const job = this.ctx.job(id);
      if (job.ended || !job.sessionIds.length) throw new Error('That job is not open.');
      const bot = this.ctx.bot(job.botId);
      const meta = await this.ctx.deps.sessions.createForBot({
        title: `${job.title} · session ${job.sessionIds.length + 1}`, config: { ...this.config(bot, effort ? { ...job, effort } : job), useWorktree: false },
        ...(job.worktree ? { checkoutBranch: job.worktree.branch } : {})
      }, { botId: bot.id, role: 'job', jobId: id });
      await this.ctx.editJob(id, (draft) => { draft.sessionIds.push(meta.id); });
      this.brief(this.ctx.job(id), meta, brief);
    });
  }

  // ---- following up ---------------------------------------------------------------------------

  /** `byUser`: this turn answers something the user wrote, so it does not count against the bot. */
  async message(id: string, text: string, { effort, byUser }: { effort?: EffortLevel; byUser: boolean }): Promise<void> {
    const job = this.ctx.job(id);
    if (job.ended && job.cleanup?.state !== 'blocked') throw new Error('That job has ended. Start a new one.');
    if (!byUser && (job.autoTurns >= MAX_AUTO_TURNS || job.checkFailures >= MAX_CHECK_FAILURES)) {
      await this.needsUser(id, 'limit', job.checkFailures >= MAX_CHECK_FAILURES ? `Its checks failed ${job.checkFailures} times in a row.` : 'It has gone back and forth without finishing.', false);
      throw new Error('This job needs the user now. Tell them where it stands and ask how to go on.');
    }
    const meta = this.ctx.deps.sessions.get(job.sessionIds[0] ?? '');
    if (!meta) throw new Error('It has not started yet.');
    if (effort && this.ctx.settled(meta)) await this.ctx.deps.sessions.setEffort(meta.id, effort).catch(this.warn(`${id} effort`));
    await this.send(job, meta, text, 'message');
    await this.ctx.editJob(id, (draft) => {
      // Work resumed on a job whose cleanup was held up: it is open again.
      delete draft.ended;
      delete draft.cleanup;
      delete draft.attention;
      if (!byUser) draft.autoTurns++;
    });
  }

  async stop(id: string): Promise<void> {
    for (const sessionId of this.ctx.job(id).sessionIds) await this.ctx.deps.sessions.stop(sessionId);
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
    const job = await this.ctx.editJob(id, (draft) => { draft.attention = { kind, text, at: this.ctx.now() }; return draft; });
    if (job && announce) await this.tell({ botId: job.botId, jobId: id, key: `attention:${id}`, title: `${id} · ${job.title}`, text: `This job needs the user. ${text}` });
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
    // Marked last: if the app dies in between, the next start tells the bot then.
    const heard = () => this.ctx.editJob(id, (draft) => { draft.seenTurns[meta.id] = turn.id; });
    if (!job.ended) {
      await this.traceWorktrees(id);
      await this.syncPr(id);
    }
    const current = this.ctx.findJob(id);
    if (!current || current.ended) { await heard(); return; }
    const reply = shorten(lastReply(await this.ctx.deps.sessions.transcript(meta.id)), 6000);
    const which = meta.id === current.sessionIds[0] ? 'Its session' : `Session ${current.sessionIds.indexOf(meta.id) + 1}`;
    const how = turn.status === 'completed' ? 'finished a turn' : turn.status === 'failed' ? `stopped with an error: ${turn.error ?? 'unknown'}` : 'was stopped';
    await this.tell({
      botId: job.botId, jobId: id, key: `turn:${meta.id}`, title: `${id} · ${job.title}`, ...(turn.status === 'interrupted' ? { quiet: true } : {}),
      text: `${which} ${how}.${current.pr?.state === 'open' ? ` Pull request ${current.pr.url}, checks ${current.pr.checks}.` : ''}${reply ? `\nIts reply:\n${reply}` : ''}`
    });
    await heard();
    this.launchReady(job.botId);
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
    const next: BotJobPr = { url: facts.url, number: facts.number, state: facts.state, ...(facts.head ? { head: facts.head } : {}), ...(facts.base ? { base: facts.base } : {}), checks: facts.checks, merge: facts.merge, headAt: before && before.head === facts.head ? before.headAt ?? this.ctx.now() : this.ctx.now() };
    const open = next.state === 'open';
    const moved = !!before && before.head !== next.head;
    const failed = open && next.checks === 'failed' && (before?.checks !== 'failed' || moved);
    const passed = open && next.checks === 'passed' && (before?.checks !== 'passed' || moved);
    const comments = open ? await this.newComments(job, facts) : [];
    const changesAsked = open && facts.decision === 'CHANGES_REQUESTED' && job.seenReview?.decision !== facts.decision;
    const outdated = !!job.mergeRequest && open && job.mergeRequest.head !== next.head;
    const failures = failed ? job.checkFailures + 1 : passed ? 0 : job.checkFailures;
    await this.ctx.editJob(id, (draft) => {
      draft.pr = next;
      draft.checkFailures = failures;
      draft.seenReview = { comments: facts.comments.length, ...(facts.decision ? { decision: facts.decision } : {}) };
      if (outdated || failed || !open) delete draft.mergeRequest;
    });
    if (outdated || failed || !open) await this.settleCard(job, next.state === 'merged' ? 'merged' : 'dismissed');
    const say = (key: string, text: string) => this.tell({ botId: job.botId, jobId: id, key: `${key}:${id}`, title: `${id} · ${job.title}`, text });
    if (failed) {
      await say('checks', `Checks failed on ${next.url} at ${next.head?.slice(0, 8)}.${failures >= MAX_CHECK_FAILURES ? ` That is ${failures} times in a row: stop and tell the user.` : ''}`);
      if (failures >= MAX_CHECK_FAILURES) await this.needsUser(id, 'limit', `Its checks failed ${failures} times in a row.`, false);
    }
    if (comments.length || changesAsked) await say('review', `${changesAsked ? 'Changes were requested' : count(comments.length, 'new comment')} on ${next.url}.${comments.length ? `\n${comments.join('\n\n')}` : ''}`);
    if (facts.conflicts && open && (moved || !before)) await say('conflicts', `${next.url} conflicts with ${next.base}.`);
    if (outdated) await say('checks', `${next.url} has new commits since you asked to merge it. Look at them and ask again.`);
    else if (passed && !job.mergeRequest) await say('checks', `Checks passed on ${next.url}.`);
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
      const cardId = job.mergeRequest?.head === head ? job.mergeRequest.cardId : undefined;
      await this.ctx.editJob(id, (draft) => { draft.mergeRequest = { head, base, summary, at: this.ctx.now(), ...(allowedBy ? { allowedBy } : {}), ...(cardId ? { cardId } : {}) }; });
      return this.tryMerge(id, true);
    });
  }

  /** `again`: the bot just asked for it, so a card that is already up doesn't stop the user's own words from counting. */
  private async tryMerge(id: string, again = false): Promise<string> {
    const job = this.ctx.job(id);
    const { pr, mergeRequest: request } = job;
    if (!pr || !request || pr.head !== request.head) return 'The pull request changed. Look at it and ask again.';
    if (pr.checks === 'running' || pr.checks === 'unknown') return 'Its checks are still running. The app carries on when they pass, and tells you if they don’t.';
    if (request.cardId && !again) return 'The user was already asked about this commit.';
    const bot = this.ctx.bot(job.botId);
    let reason = 'This bot is set to always ask.';
    if (bot.merge === 'auto' || request.allowedBy) {
      if (pr.checks === 'none' && this.ctx.now() - (pr.headAt ?? 0) < CHECKS_APPEAR_MS) return 'Its checks may not have started yet. The app looks again in a moment, and tells you how it goes.';
      const failure = await this.mergeNow(request.head, request.base, pr.url);
      if (!failure) {
        await this.confirmMerged(id, 'bot');
        return 'Merged.';
      }
      reason = `It could not be merged for you: ${failure}`;
    }
    if (request.cardId) return `${reason} The user still has the card for it.`;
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

  /** Merges the exact commit that was judged, or says why not. */
  private async mergeNow(head: string, base: string, url: string): Promise<string | undefined> {
    const { github } = this.ctx.deps;
    const preview = await github.preview(url);
    if ('error' in preview) return preview.error;
    if (preview.warning) return preview.warning;
    if (preview.hasHooks) return 'This branch has merge hooks.';
    if (preview.head !== head || preview.base !== base) return 'It changed after it was checked.';
    const method = preview.drafts.SQUASH ? 'SQUASH' as const : 'MERGE' as const;
    const draft = preview.drafts[method];
    if (!draft) return 'GitHub offers no merge method for it.';
    const result = await github.merge({ url, head, base, method, ...draft });
    return result.ok ? undefined : result.output ?? 'GitHub did not confirm the merge.';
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
      await this.ctx.editJob(job.id, (draft) => { draft.sentBack++; delete draft.mergeRequest; });
      await this.tell({ botId: job.botId, jobId: job.id, key: `merge:${job.id}`, title: `${job.id} · ${job.title}`, quiet: true, text: 'The user dismissed the merge request. Don’t ask again until something changed or they say so.' });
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
    const say = (text: string) => this.tell({ botId: job.botId, jobId: id, key: `end:${id}`, title: `${id} · ${job.title}`, text });
    let message: string;
    try {
      const restoreId = await this.tidy(job);
      await this.ctx.editJob(id, (draft) => { draft.cleanup = { state: 'done', at: this.ctx.now(), ...(restoreId ? { restoreId } : {}) }; });
      message = `${job.ended?.summary ?? ''} ${job.worktree ? 'Its sessions, worktree and local branch are cleaned up.' : 'Its session is filed away.'}${restoreId ? ' A restore point is kept for 30 days.' : ''}`.trim();
    } catch (error) {
      const reason = errorMessage(error);
      await this.ctx.editJob(id, (draft) => { draft.cleanup = { state: 'blocked', reason, at: this.ctx.now() }; });
      message = `The job ended, but nothing was removed: ${reason}`;
    }
    await say(message);
    if (job.ended?.outcome === 'landed') this.onLanded(job.botId);
    this.launchReady(job.botId);
    return message;
  }

  retryCleanup(id: string): Promise<string> {
    return this.lanes.run(id, async () => {
      if (this.ctx.job(id).cleanup?.state !== 'blocked') throw new Error('Nothing is waiting to be cleaned up.');
      await this.ctx.editJob(id, (draft) => { draft.cleanup = { state: 'pending', at: this.ctx.now() }; });
      return this.cleanUp(id);
    });
  }

  private async tidy(job: BotJob): Promise<string | undefined> {
    const { deps } = this.ctx;
    const sessions = this.ctx.sessionsOf(job).filter((meta) => !meta.archived);
    for (const meta of sessions) await deps.sessions.stop(meta.id);
    const archive = async () => { for (const meta of sessions) await deps.sessions.archiveForBot(meta.id); };
    const root = job.worktree && await gitRoot(job.projectRoot);
    if (!job.worktree || !root) {
      await archive();
      return undefined;
    }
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

    const main = entries.find((entry) => entry.branch === worktree.branch || samePath(entry.path, worktree.path));
    const places = [
      { path: main?.path, branch: worktree.branch, entry: main, own: true },
      ...job.extras.map((extra) => ({ path: extra.path, branch: extra.branch, entry: entries.find((entry) => samePath(entry.path, extra.path)), own: false }))
    ];
    // Look at everything before touching anything: a half-cleaned job would be harder to settle.
    const plan: CleanupStep[] = [];
    for (const { path: place, branch, entry, own } of places) {
      const names = [...new Set([branch, entry?.branch ?? ''])].filter(Boolean);
      const branches = (await Promise.all(names.map(async (name) => ({ name, head: await tipOf(name) })))).filter(({ head }) => head);
      const head = entry?.head || branches[0]?.head;
      if (!head) continue; // Already gone.
      const state = place && entry && await exists(place) ? await checkoutState(place) : undefined;
      const folder = path.basename(place ?? '');
      if (state && !state.changed) throw new Error(`Git could not check ${folder}.`);
      if (state?.midOperation) throw new Error(`A rebase or merge is unfinished in ${folder}.`);
      const changed = state?.changed ?? [];
      if (changed.length && !dropped) throw new Error(`${count(changed.length, 'uncommitted file')} in ${folder}: ${some(changed)}.`);
      const unlanded = (await Promise.all([head, ...branches.map((tip) => tip.head)].map(async (tip) => await holds(tip) ? undefined : tip))).find(Boolean);
      if (unlanded && own && !dropped) {
        const ahead = Number((await git(root, ['rev-list', '--count', `${base?.sha}..${unlanded}`])).stdout.trim()) || 1;
        throw new Error(`${count(ahead, 'commit')} on ${branch} never landed on ${base?.name}.`);
      }
      plan.push({ ...(entry ? { path: entry.path } : {}), branches, head, changed, keep: !!unlanded || changed.length > 0, branch: branch || `restored/${head.slice(0, 8)}` });
    }
    await archive();
    if (plan.length) await deps.endProcesses?.(job.sessionIds);
    return this.repos.run(worktreeKey(root), () => this.takeDown(job, root, plan));
  }

  private async takeDown(job: BotJob, root: string, plan: readonly CleanupStep[]): Promise<string | undefined> {
    let restoreId: string | undefined;
    for (const step of plan) {
      let tree: string | undefined;
      if (step.keep) {
        const saved = await saveRestorePoint({ root, head: step.head, branch: step.branch, label: job.title, ...(step.path ? { checkout: step.path } : {}), changed: step.changed, now: this.ctx.now() });
        await this.ctx.update((draft) => { draft.restore.push(saved.point); });
        restoreId ??= saved.point.id;
        tree = saved.tree;
      }
      if (step.path) await removeCheckout(root, step.path, { head: step.head, ...(tree ? { tree } : {}) });
      for (const { name, head } of step.branches) await deleteBranch(root, name, head);
    }
    return restoreId;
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
