/**
 * A job's pull request: what GitHub says about it, and the merge. The bot and the user say what should happen;
 * whether a merge goes out is decided here, from what the job, its review and GitHub say right before it does.
 */
import { createHash, randomUUID } from 'node:crypto';
import { isPaused, mergesItself, MAX_CHECK_FAILURES, type BotJob, type BotJobPr } from '../../shared/bots';
import type { MergeQueueView } from '../../shared/merge-queue';
import type { GitMergeRequest, MergeCard, TranscriptItem } from '../../shared/types';
import { git } from '../git/exec';
import type { PrComment, PrFacts } from '../git/github';
import { UNCONFIRMED } from '../git/pr-merge';
import { MergeQueue, UNCLEAR, type Turn } from '../integration/queue';
import type { MergeHold } from '../review/service';
import type { ReviewStore } from '../review/store';
import { count } from './cleanup';
import { errorMessage } from '../util/async';
import { Lanes, newId, type BotContext, type NewEvent } from './context';
import { mergeCommand } from './merge-words';
import { shorten } from './prompts';
import type { BotEvent, BotState } from './store';
import { isStallNews } from './watch';
import { isAncestor, projectBase } from './worktrees';

/** GitHub lists a new commit's checks some seconds after the push, so none yet doesn't mean there are none. */
const CHECKS_APPEAR_MS = 90_000;
/** How long GitHub may take to work out whether a pull request can be merged, before the user is asked instead. */
const CONFIRMS_MS = 10 * 60_000;

const UNREAD = 'Nothing was merged, because the user wrote something you haven’t read yet. End your turn, read it, and ask again only if it still stands.';
const CHANGED = 'Nothing was merged, because something changed after you asked: the user wrote or clicked something, or the job went on. Ask again only if it still stands.';
const ASKED = 'The user was already asked about this commit.';

/** Takes back what the bot asked for, unless the user has a card for it to decide on. */
export const withdraw = (job: BotJob): void => { if (!job.mergeRequest?.cardId) delete job.mergeRequest; };

const BUSY = 'It is still working. Wait for its update.';
export const PARTWAY = 'A usage limit stopped it partway, so it can’t be merged or finished before it has gone on.';

/** What the user wrote, when a turn answers them. */
export interface Said {
  item: string;
  text: string;
}

/** What a review has to say about a merge. `blocks`: nothing may be merged past it. */
export interface MergeReviews {
  /** The merge queue is saved beside them. */
  readonly store: ReviewStore;
  blocks(id: string): boolean;
  beforeMerge(id: string, pr: { url: string; head: string; base: string }, may: () => boolean): Promise<MergeHold>;
}

/** What merging needs to know of the rest of a job, and the few things it sets off there. */
export interface JobPrHost {
  /** One step at a time per job. */
  readonly lanes: Lanes;
  lane(id: string, what: string, work: () => Promise<unknown>): void;
  warn(what: string): (error: unknown) => void;
  /** Saves news for the bot in one step with the change it is news of. */
  tell(news: NewEvent | readonly NewEvent[], change?: (draft: BotState) => void): Promise<void>;
  /** News a bot has not been given yet. */
  unheard(botId: string): readonly BotEvent[];
  /** Whether the user wrote something that has not reached the bot yet. */
  unread(botId: string): boolean;
  /** Whether the user changed the bot since its harness was told who it is. */
  outdated(botId: string): boolean;
  reviews(): MergeReviews | undefined;
  openJobs(botId: string): BotJob[];
  isBusy(job: BotJob): boolean;
  reports(job: BotJob): boolean;
  isWorking(job: BotJob): boolean;
  hasWork(job: BotJob): boolean;
  isStopUnsaved(id: string): boolean;
  settleStops(id: string): Promise<void>;
  end(id: string, outcome: 'landed' | 'dropped', summary: string): Promise<unknown>;
}

/** What somebody wrote on a pull request, and where. */
export const commentText = ({ author = 'Someone', where, body }: PrComment, limit: number, note = ''): string => `${author}${where ? ` on ${where}` : ''}${note}: ${shorten(body, limit)}`;

export const textsIn = (value: unknown): string[] => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(textsIn) : [];
/** However a command quoted it. */
const bare = (text: string): string => text.replace(/[\s\\"'`]+/g, '');
const POSTS = /\bgh\b[^]*\b(?:comment|review|api|create|edit)\b/;
const FROM_FILE = /(?:--body-file|--input|-F)\b|=@/;

/**
 * Whether a job seems to have written this comment itself. It posts from the user's own GitHub account, so
 * this looks for the words in what its commands posted around then. Only a guess: it decides whether the
 * comment wakes the bot, never whether the bot gets to read it.
 */
function looksPostedBy(inputs: readonly { at: number; texts: string[] }[], { author, body, createdAt }: PrComment, account: string | undefined): boolean {
  if (!author || author !== account || createdAt === undefined) return false;
  const around = inputs.filter(({ at }) => createdAt > at - 60_000 && createdAt < at + 10 * 60_000).flatMap(({ texts }) => texts);
  const posting = around.filter((text) => POSTS.test(text));
  const words = bare(body);
  // A few letters turn up in any command, so a short one has to stand there on its own.
  if (posting.some((text) => body.length < 20 ? text.includes(`"${body}"`) || text.includes(`'${body}'`) : bare(text).includes(words))) return true;
  const written = (text: string) => bare(text) === words || bare(/<<-?\s*(["']?)(\w+)\1[^\n]*\n([^]*?)\n\s*\2/.exec(text)?.[3] ?? '') === words;
  return posting.some((text) => FROM_FILE.test(text)) && around.some(written);
}

/** A comment as it reads now. Edited, it is news again. */
const versionOf = ({ id, body }: PrComment): string => `${id}:${createHash('sha256').update(body).digest('hex').slice(0, 12)}`;

export class JobPr {
  /** Rises with everything that can change whether a job should merge: what the user writes and clicks, and what the job itself does. */
  private readonly changes = new Map<string, number>();
  private readonly run = randomUUID();
  /** News a bot was shown when it asked to merge, ahead of the update that brings it. */
  private readonly shown = new Set<string>();
  /** One merge at a time into each target branch, so that none goes out on a tip another has just moved. */
  private readonly targets = new Lanes();
  /** Since when GitHub can't say whether a job's pull request can be merged. */
  private readonly undecided = new Map<string, number>();
  /** Jobs whose merge GitHub has right now, which is too late to stop. */
  private readonly sending = new Set<string>();
  /** The last message each bot took a command to merge one job from, and which job. */
  private readonly commands = new Map<string, { item: string; job: string }>();
  private readonly polledAt = new Map<string, number>();
  /** Whose turn it is, if the user wants merges in order. What may be merged is decided here all the same. */
  readonly queue: MergeQueue;

  constructor(private readonly ctx: BotContext, private readonly host: JobPrHost) {
    this.queue = new MergeQueue({
      store: () => host.reviews()?.store, facts: (target) => ctx.deps.github.facts(target), now: () => ctx.now(), warn: host.warn,
      titleOf: (id) => ctx.findJob(id)?.title ?? 'another job',
      stands: ({ jobId, head }) => { const job = ctx.findJob(jobId); return !!job && !job.ended && job.pr?.checks !== 'failed' && job.mergeRequest?.head === head && this.leave(jobId, false) === 'merge'; }
    });
  }

  queueView(): MergeQueueView | undefined {
    return this.queue.view(({ jobId, head }) => { const job = this.ctx.findJob(jobId); return !!job && !job.ended && job.mergeRequest?.head === head; });
  }

  tidyQueue(): Promise<void> { return this.queue.tidy((id) => { const job = this.ctx.findJob(id); return !job || !!job.ended; }, (id) => !this.ctx.findJob(id)); }

  /** When GitHub was last asked about it. */
  lastAsked(id: string): number { return this.polledAt.get(id) ?? 0; }

  /** Where a job stands right now. After a restart it never matches what was saved, so the bot decides again. */
  private asOf(id: string): string { return `${this.run}:${this.changes.get(id) ?? 0}`; }

  /** Called the moment something happens, so a merge that is being prepared right then doesn't go out either. */
  touch(id: string): void { this.changes.set(id, (this.changes.get(id) ?? 0) + 1); }

  /** GitHub has its merge right now, so nothing can stop that any more. */
  isSending(id: string): boolean { return this.sending.has(id); }

  mergeNews({ id, botId, title }: BotJob, text: string): NewEvent {
    return { botId, jobId: id, key: `merge:${id}`, title: `${id} · ${title}`, quiet: true, text };
  }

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

  /** Where the job's own branches stand. */
  async tips(job: BotJob): Promise<string[]> {
    const branches = [...(job.worktree ? [job.worktree] : []), ...job.extras].flatMap(({ branch }) => branch || []);
    return (await Promise.all(branches.map(async (branch) => (await git(job.projectRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).stdout.trim()))).filter(Boolean);
  }

  /** Its pull request as it is right now: null when there is none, undefined when GitHub could not be asked. */
  private async findPr(job: BotJob): Promise<PrFacts | null | undefined> {
    if (!job.worktree) return null;
    const targets = [
      { root: job.projectRoot, branch: job.worktree.branch },
      ...this.ctx.sessionsOf(job).flatMap((meta) => meta.pullRequest ? [{ url: meta.pullRequest.url }] : []),
      ...(job.pr ? [{ url: job.pr.url }] : [])
    ];
    let asked = true;
    for (const target of targets) {
      const facts = await this.ctx.deps.github.facts(target);
      if (facts && await this.belongs(job, facts)) return facts;
      if (facts === undefined) asked = false;
    }
    return asked ? null : undefined;
  }

  /** What was written on the pull request since the bot last heard, and whether the job seems to have written it. */
  private async newComments(job: BotJob, facts: PrFacts): Promise<{ text: string; own: boolean }[]> {
    const seen = job.seenReview?.comments ?? [];
    const fresh = facts.comments.filter((comment) => !seen.includes(versionOf(comment)));
    if (!fresh.length) return [];
    const inputs = (await Promise.all(job.sessionIds.map((id) => this.ctx.deps.sessions.transcript(id)))).flat()
      .flatMap((item) => item.kind === 'tool' ? [{ at: item.ts, texts: textsIn(item.input) }] : []);
    return fresh.map((comment) => {
      const own = looksPostedBy(inputs, comment, facts.author);
      const edited = seen.some((version) => version.startsWith(`${comment.id}:`));
      return { own, text: commentText(comment, 1500, own ? ', probably the job itself' : edited ? ' (edited)' : '') };
    });
  }

  /** `why`: a turn of the job is over and gets reported, or the bot is about to ask for a merge, which decides about an older request too. Says whether GitHub could be asked. */
  async syncPr(id: string, why?: 'turn' | 'asking'): Promise<boolean> {
    const asking = why === 'asking';
    const job = this.ctx.findJob(id);
    if (!job?.worktree || job.ended) return true;
    this.polledAt.set(id, this.ctx.now());
    const facts = await this.findPr(job);
    if (!facts) return facts === null;
    await this.queue.saw(id, facts);
    const before = job.pr?.url === facts.url ? job.pr : undefined;
    const now = this.ctx.now();
    const next: BotJobPr = {
      url: facts.url, number: facts.number, state: facts.state, ...(facts.head ? { head: facts.head } : {}), ...(facts.base ? { base: facts.base } : {}), checks: facts.checks, merge: facts.merge,
      openedAt: before?.openedAt ?? now, headAt: before && before.head === facts.head ? before.headAt ?? now : now, ...(facts.incomplete ? { incomplete: true } : {})
    };
    const open = next.state === 'open';
    const moved = !!before && before.head !== next.head;
    const failed = open && next.checks === 'failed' && (before?.checks !== 'failed' || moved);
    const passed = open && next.checks === 'passed' && (before?.checks !== 'passed' || moved);
    const comments = open ? await this.newComments(job, facts) : [];
    const changesAsked = open && facts.decision === 'CHANGES_REQUESTED' && job.seenReview?.decision !== facts.decision;
    const elsewhere = !!job.mergeRequest && open && !!next.base && job.mergeRequest.base !== next.base;
    const outdated = elsewhere || !!job.mergeRequest && open && job.mergeRequest.head !== next.head;
    // Whoever pushed it: the bot has only heard about what the job reported. A job at work, or just done, reports soon.
    const unreported = open && !!next.head && !job.reported?.includes(next.head) && (why === 'turn' || !this.host.isBusy(job) && !this.host.reports(job));
    const failures = failed ? job.checkFailures + 1 : passed ? 0 : job.checkFailures;
    const stuck = failed && failures >= MAX_CHECK_FAILURES;

    const news: NewEvent[] = [];
    const say = (key: string, text: string, quiet = false) => news.push({ botId: job.botId, jobId: id, key: `${key}:${id}`, title: `${id} · ${job.title}`, text, ...(quiet ? { quiet } : {}) });
    if (failed) say('checks', `Checks failed on ${next.url} at ${next.head?.slice(0, 8)}.${stuck ? ` That is ${failures} times in a row: stop and tell the user.` : ''}`);
    const reviewed = comments.length > 0 || changesAsked;
    // What the bot asked for before it reads this may not stand any more.
    const onHold = reviewed && !!job.mergeRequest && !job.mergeRequest.cardId;
    if (reviewed) {
      // Each stands by itself: a later one doesn't say what an earlier one said.
      say(`review.${newId('ev')}`, `${changesAsked ? 'Changes were requested' : count(comments.length, 'new comment')} on ${next.url}.${comments.length ? `\n${comments.map(({ text }) => text).join('\n\n')}` : ''}${onHold && !asking ? '\nThe merge you asked for is on hold. If it still stands, call request_merge again.' : ''}`,
        !onHold && !changesAsked && comments.every(({ own }) => own));
    }
    if (facts.conflicts && open && (moved || !before)) say('conflicts', `${next.url} conflicts with ${next.base}.`);
    if (elsewhere) say('commits', `${next.url} goes to ${next.base} now, not to ${job.mergeRequest?.base}, which you asked to merge it into. Look at it and ask again.`);
    else if (outdated) say('commits', `${next.url} has new commits since you asked to merge it. Look at them and ask again.`);
    else if (unreported) say('commits', `${next.url} is at ${next.head?.slice(0, 8)}, which is not what this job last reported. Look at what changed before you ask to merge it.`);
    if (passed && !asking && (!job.mergeRequest || onHold || outdated)) say('checks', `Checks passed on ${next.url}.`);
    const change = this.ctx.jobChange(id, (draft) => {
      draft.pr = next;
      draft.checkFailures = failures;
      if (next.head && (outdated || unreported)) draft.reported = [...draft.reported ?? [], next.head];
      // One that couldn't be read this time is not new the next.
      draft.seenReview = { comments: [...new Set([...draft.seenReview?.comments ?? [], ...facts.comments.map(versionOf)])], ...(facts.decision ? { decision: facts.decision } : {}) };
      if (outdated || failed || !open) delete draft.mergeRequest;
      else if (onHold) withdraw(draft);
      if (stuck) draft.attention = { kind: 'limit', text: `Its checks failed ${failures} times in a row.`, at: now };
    });
    if (news.length) await this.host.tell(news, change);
    else await this.ctx.update(change);
    if (outdated || failed || !open) await this.settleCard(job, next.state === 'merged' ? 'merged' : 'dismissed');
    if (!open) await this.followGitHub(id, next.state);
    else if (!asking && this.ctx.job(id).mergeRequest) await this.tryMerge(id);
    return true;
  }

  /** Merged or closed on GitHub, by anyone. A session still at work finishes its turn first. */
  private async followGitHub(id: string, state: BotJobPr['state']): Promise<void> {
    const job = this.ctx.job(id);
    if (this.host.isBusy(job)) return;
    if (state === 'merged') {
      await this.ctx.editJob(id, (draft) => { draft.mergedBy ??= job.pr && this.queue.hasLanded(id, job.pr.url) ? 'bot' : 'you'; });
      await this.host.end(id, 'landed', `Pull request ${job.pr?.number} was merged.`);
    } else await this.host.end(id, 'dropped', `Pull request ${job.pr?.number} was closed without merging.`);
  }

  // ---- merging --------------------------------------------------------------------------------

  /** A message that says only "merge it" lets one job through; one that says "merge both" lets every job through that the bot asks about in that turn. */
  private isTold(job: BotJob, said: Said | undefined): boolean {
    const command = said && mergeCommand(said.text, job);
    if (!said || !command) return false;
    const last = this.commands.get(job.botId);
    if (command === 'one' && last?.item === said.item && last.job !== job.id) return false;
    this.commands.set(job.botId, { item: said.item, job: job.id });
    return true;
  }

  /** The bot judged the current head ready. Whether that is enough to merge is not the bot's call. `said`: what the user wrote, when this turn answers them. `card`: ask them in any case. */
  requestMerge(id: string, summary: string, said?: Promise<Said | undefined>, card = false): Promise<string> {
    // Saved whatever comes of this call: a later one, or a new commit, must not get past it.
    const flagged = card ? this.ctx.editJob(id, (draft) => { draft.ownWord = true; }) : undefined;
    const told = said?.catch((error: unknown): undefined => { this.host.warn(`${id} could not read the user’s message`)(error); });
    const { botId, ended } = this.ctx.job(id);
    if (ended) return Promise.resolve(`It already ended: ${ended.summary}`);
    if (this.host.unread(botId)) return Promise.resolve(flagged).then(() => UNREAD);
    if (this.host.isStopUnsaved(id)) return Promise.resolve(flagged).then(() => this.host.settleStops(id)).then(() => this.requestMerge(id, summary, said, card));
    const asOf = this.asOf(id);
    // This turn began before the user changed the bot. That is enough to ask them, and to merge the next one decides.
    const outdated = this.host.outdated(botId);
    const read = new Set(this.shown);
    return this.host.lanes.run(id, async () => {
      await flagged;
      const current = await this.syncPr(id, 'asking');
      const allowed = await told;
      const job = this.ctx.job(id);
      const { pr } = job;
      if (job.ended) return `It already ended: ${job.ended.summary}`;
      if (this.asOf(id) !== asOf) return CHANGED;
      const go = this.isTold(job, allowed);
      const notReady = isPaused(job) && !this.host.isWorking(job) ? PARTWAY : this.host.hasWork(job) ? BUSY : this.host.reports(job) ? 'It has just finished a turn. Wait for its update.'
        : !current && !pr ? 'GitHub could not be asked. Try again in a moment.' : pr?.state !== 'open' || !pr.head || !pr.base ? 'It has no open pull request.' : undefined;
      if (notReady && !go) throw new Error(notReady);
      const failed = !notReady && pr?.checks === 'failed';
      // Not its checks, nor that it was quiet: both are looked at anyway.
      const news = this.host.unheard(botId).filter((event) => (event.jobId ?? id) === id && !event.key.startsWith('checks:') && !isStallNews(event) && !read.has(event.id));
      const ask = !notReady && !failed && !news.length && pr?.head && pr.base ? { head: pr.head, base: pr.base } : undefined;
      // Something the user clicks from here on is saved after this, so it wins.
      await this.ctx.editJob(id, (draft) => {
        if (go && !card) draft.mayMerge = true;
        // It is to go on.
        if (ask) delete draft.hold;
        const before = draft.mergeRequest?.head === ask?.head ? draft.mergeRequest : undefined;
        if (ask) draft.mergeRequest = { ...ask, summary, at: before?.at ?? this.ctx.now(), asOf: outdated ? 'before a change' : asOf, ...(before?.reason ? { reason: before.reason } : {}), ...(before?.cardId ? { cardId: before.cardId } : {}) };
      });
      if (notReady) return `The user lets this one merge without being asked again, but it isn’t ready: ${notReady} Ask again then.`;
      if (failed) throw new Error('Its checks failed. Fix them first.');
      if (news.length) {
        for (const event of news) this.shown.add(event.id);
        return `Nothing was merged, because of something you haven’t read yet.\n${news.map((event) => event.text).join('\n')}\nIf the merge still stands, call request_merge again.`;
      }
      // What was seen before may have changed. The request stands, so the next look goes on from here.
      if (!current) return 'GitHub could not be asked just now, so nothing was merged yet. The app looks again in a minute, and tells you how it goes.';
      return this.tryMerge(id, !outdated);
    });
  }

  /** What may happen to a request right now. Nothing here waits for anything, so the answer still holds when the merge goes out. */
  private leave(id: string, again: boolean): 'merge' | 'ask' | 'changed' | 'busy' {
    const job = this.ctx.job(id);
    const stands = job.mergeRequest?.asOf === this.asOf(id);
    if (!job.mergeRequest || again && !stands) return 'changed';
    if (this.host.hasWork(job)) return 'busy';
    // A card can always be shown: then the user decides.
    if (this.ctx.automation.stopped || !mergesItself(job, this.ctx.bot(job.botId))) return 'ask';
    return stands ? 'merge' : 'changed';
  }

  /** `again`: someone just asked for it, so a card that is already up doesn't end it here. */
  private async tryMerge(id: string, again = false): Promise<string> {
    // Whatever was asked or switched meanwhile, GitHub may have this merge.
    if (this.queue.isUnclear(id)) return UNCLEAR;
    const { pr, mergeRequest: request } = this.ctx.job(id);
    if (!this.queue.on || !pr || !request) return this.mergeNow(id, again);
    let turn: Turn;
    try { turn = await this.queue.enter({ jobId: id, url: pr.url, ...request }); } catch (error) { return this.mergeNow(id, again, errorMessage(error)); }
    let said = '';
    try {
      said = await this.mergeNow(id, again, turn);
      return said;
    } finally {
      const after = this.ctx.findJob(id);
      const card = after?.mergeRequest?.cardId ? after.mergeRequest : undefined;
      // Only its first sentence: the rest is for the bot.
      await turn.end(card ? card.reason ?? 'It waits for your word.' : /^[^]*?[.!?](?=\s|$)/.exec(said)?.[0] ?? said, !!card);
      if (!after || after.ended) await this.tidyQueue().catch(this.host.warn(`${id} place`));
    }
  }

  /** `turn`: its place in the merge queue, if that is on, or why it has none. Then the user is asked instead. */
  private async mergeNow(id: string, again: boolean, turn?: Turn | string): Promise<string> {
    const inOrder = typeof turn === 'object' ? turn : undefined;
    const job = this.ctx.job(id);
    const { pr, mergeRequest: request } = job;
    if (!pr || !request || pr.head !== request.head || pr.base !== request.base) return 'The pull request changed. Look at it and ask again.';
    if (pr.checks === 'running' || pr.checks === 'unknown') return 'Its checks are still running. The app carries on when they pass, and tells you if they don’t.';
    if (request.cardId && !again) return ASKED;
    let leave = this.leave(id, again);
    let failure: string | undefined;
    let held: MergeHold | undefined;
    if (leave === 'ask') {
      held = await this.host.reviews()?.beforeMerge(id, { url: pr.url, ...request }, () => false);
      leave = this.leave(id, again);
      if (held?.wait && (leave === 'merge' || leave === 'ask')) return held.wait;
      if (leave === 'merge') return 'The user has just let it through. The app looks again in a minute, and tells you how it goes.';
    }
    if (leave === 'merge') {
      if (pr.checks === 'none' && this.ctx.now() - (pr.headAt ?? 0) < CHECKS_APPEAR_MS) return 'Its checks may not have started yet. The app looks again in a moment, and tells you how it goes.';
      // One that went out and did not land is not sent again by itself.
      const stuck = typeof turn === 'string' ? turn : again ? undefined : inOrder?.failed();
      const ready = stuck ?? (pr.incomplete ? 'Some of its comments could not be read.' : await this.readyMerge(request.head, request.base, pr.url));
      if (typeof ready === 'string') failure = ready;
      else if (this.leave(id, again) === 'merge') {
        const merge = () => this.targets.run(`${job.projectRoot}\n${request.base}`, async () => {
          const ahead = await inOrder?.blocked();
          if (ahead) held = { wait: ahead };
          if (ahead) return ahead;
          // The last thing before it goes: the target can have moved until now.
          held = await this.host.reviews()?.beforeMerge(id, { url: pr.url, ...request }, () => this.leave(id, again) === 'merge');
          // Another wait doesn't say that it is done with that.
          if (held?.keeps || !held?.wait) await inOrder?.prepares(!!held?.keeps);
          // It can have waited long for its turn. What is taken back by now is not even written down.
          if (inOrder && !held?.wait && !held?.ask && this.leave(id, again) !== 'merge') return 'Something changed meanwhile.';
          return held?.wait ?? held?.ask ?? this.sendMerge(id, again, ready, inOrder);
        });
        failure = await (inOrder ? inOrder.run(merge).catch(errorMessage) : merge());
        if (!failure) {
          await this.confirmMerged(id, 'bot');
          return 'Merged.';
        }
        if (failure === UNCLEAR) return UNCLEAR;
      }
      // Somebody was faster on GitHub, which is no failure.
      if (inOrder && failure && !held?.wait && !held?.ask && await inOrder.isMerged()) {
        await this.confirmMerged(id, this.queue.hasLanded(id, pr.url) ? 'bot' : 'you');
        return 'It was merged on GitHub meanwhile.';
      }
      // GitHub takes a while to answer. If the request was taken back since, it doesn't matter what GitHub said.
      leave = this.leave(id, again);
      if (held?.wait && (leave === 'merge' || leave === 'ask')) return held.wait;
      if (failure && !held?.ask && leave === 'merge' && this.host.reviews()?.blocks(id)) return 'A review of it has just begun, so nothing was merged. The app looks again after that.';
      if (leave !== 'merge') failure = undefined;
      const hesitates = failure === UNCONFIRMED ? this.undecided.get(id) ?? this.ctx.now() : undefined;
      if (hesitates === undefined) this.undecided.delete(id);
      else {
        this.undecided.set(id, hesitates);
        if (this.ctx.now() - hesitates < CONFIRMS_MS) return 'GitHub has not worked out yet whether it can be merged. The app looks again in a minute, and tells you how it goes.';
      }
    }
    // Its report takes back what was asked, and the bot decides then.
    if (leave === 'busy' || leave === 'changed' && this.host.reports(job)) return 'Nothing was merged, because the job is at work again or has only just finished. You’ll be told when it reports.';
    if (leave === 'changed') {
      // Whoever took it back knows, or has told the bot.
      if (!this.ctx.job(id).mergeRequest) return CHANGED;
      await this.host.tell(again ? [] : { ...this.mergeNews(job, `${pr.url} is ready to merge, but the user wrote to you or changed something about you, or Vocs Code was restarted, after you asked for that. If it still stands, call request_merge again.`), key: `ready:${id}`, quiet: false },
        this.ctx.jobChange(id, withdraw));
      return CHANGED;
    }
    if (request.cardId) return failure ? `It could not be merged: ${failure} The user still has the card for it.` : ASKED;
    const bot = this.ctx.bot(job.botId);
    const chat = bot.chatSessionId;
    if (!chat) throw new Error('The bot’s conversation is gone.');
    const reason = held?.ask && (!failure || failure === held.ask) ? held.ask : failure ? `It could not be merged for you: ${failure}` : this.ctx.automation.stopped ? 'You stopped all automation, so nothing is merged by itself.' : job.ownWord && (job.mayMerge ?? bot.merge === 'auto') ? `${bot.name} wants your own word for this one, although it may merge.` : job.mayMerge === false ? 'This job asks before it is merged.' : 'This bot is set to always ask.';
    const card: MergeCard = { url: pr.url, head: request.head, base: request.base, summary: request.summary, reason, sessionId: chat, source: 'tool' };
    const cardId = this.ctx.deps.sessions.postCard(chat, { text: `Merge requested: ${pr.url} — ${request.summary}`, mergeRequest: card });
    await this.ctx.editJob(id, (draft) => { if (draft.mergeRequest) Object.assign(draft.mergeRequest, { cardId, reason }); });
    this.ctx.deps.notify(chat, bot.name, `Ready to merge: ${job.title}`, 'approval');
    return 'The user was asked, with a card in this chat. Don’t ask again; you’ll be told what they decide.';
  }

  /** The card that asks about this job, if it is in the bot's current conversation. */
  private async cardOf({ botId, mergeRequest }: BotJob): Promise<Extract<TranscriptItem, { kind: 'info' }> | undefined> {
    const chat = this.ctx.bot(botId).chatSessionId;
    if (!chat || !mergeRequest?.cardId || !this.ctx.deps.sessions.get(chat)) return undefined;
    const card = (await this.ctx.deps.sessions.transcript(chat)).find((item) => item.id === mergeRequest.cardId);
    return card?.kind === 'info' ? card : undefined;
  }

  /** A card can go with the conversation it was in, or with a message that was edited. The question still stands, so it is asked again. */
  restoreCards(botId: string): void {
    for (const { id } of this.host.openJobs(botId).filter((job) => job.mergeRequest?.cardId)) {
      this.host.lane(id, 'card', async () => {
        const job = this.ctx.job(id);
        if (!job.mergeRequest?.cardId || await this.cardOf(job)) return;
        await this.ctx.editJob(id, (draft) => { delete draft.mergeRequest?.cardId; });
        await this.tryMerge(id);
      });
    }
  }

  /** `job` as it was when it asked. A card nobody can act on any more says so, instead of failing when it is clicked. */
  async settleCard(job: BotJob, outcome: 'merged' | 'dismissed'): Promise<void> {
    const card = await this.cardOf(job);
    const chat = this.ctx.bot(job.botId).chatSessionId;
    if (chat && card?.mergeRequest && !card.mergeRequest.outcome) this.ctx.deps.sessions.resolveMergeCard(chat, card, outcome);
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

  private async sendMerge(id: string, again: boolean, request: GitMergeRequest, turn?: Turn): Promise<string | undefined> {
    // GitHub is asked about it once more before it gets the merge, so only then is it too late to stop.
    const wanted = () => {
      if (this.leave(id, again) !== 'merge' || this.host.reviews()?.blocks(id)) return false;
      this.sending.add(id);
      return true;
    };
    try {
      if (turn) return await turn.send((last) => this.ctx.deps.github.merge(request, last), wanted);
      const result = await this.ctx.deps.github.merge(request, wanted);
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
    const job = this.ctx.state.jobs.find(({ ended, pr, mergeRequest: request }) => !ended && !!request
      // The card is up a moment before its id is saved.
      && (request.cardId ? request.cardId === cardId : pr?.url === card.url && request.head === card.head));
    if (!job || !card.outcome) return;
    if (card.outcome === 'merged') {
      this.host.lane(job.id, 'merge', () => this.confirmMerged(job.id, 'you'));
      return;
    }
    this.touch(job.id);
    this.host.lane(job.id, 'merge', async () => {
      await this.host.tell({ botId: job.botId, jobId: job.id, key: `merge:${job.id}`, title: `${job.id} · ${job.title}`, quiet: true, text: 'The user dismissed the merge request. Don’t ask again until something changed or they say so.' },
        this.ctx.jobChange(job.id, (draft) => { draft.sentBack++; draft.mayMerge = false; delete draft.mergeRequest; }));
    });
  }
}
