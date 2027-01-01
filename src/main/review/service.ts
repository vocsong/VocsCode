/**
 * Reviews of a job, from the user's click to the result: which commit, which session, how often, and what comes of
 * it. A review is advice. It never merges or pushes, and it is no permission for either.
 */
import { randomBytes } from 'node:crypto';
import { botProjects, MAX_AUTO_TURNS, MAX_CHECK_FAILURES, type Bot, type BotJob } from '../../shared/bots';
import { AXIS_WORDS, axesOf, BASE_LIMITS, criteriaIn, criteriaOf, criterionId, INDEPENDENCE_WORDS, isAnswered, isLiveInvestigation, isLiveReview, canReview, decidedByTest, REVIEW_AXES, REVIEW_LIMITS, sameCriteria, STATUS_WORDS, type BaseCheck, type DeliveryScope, type Diagnosis, type HandedOver, type Investigation, type InvestigationQuote, type JobInvestigation, type JobReview, type ReviewAxis, type ReviewAttempt, type ReviewCandidate, type ReviewFinding, type ReviewOperation, type ReviewQuote, type ReviewState } from '../../shared/review';
import type { AutoChange, AutoQuote, AutoView } from '../../shared/review-auto';
import { OWN_REVIEWS } from '../../shared/own-review';
import type { SessionEvent, SessionMeta, TranscriptItem } from '../../shared/types';
import type { UsageLimit } from '../../shared/usage-limit';
import { WorktreeLeaseConflictError } from '../../shared/worktree-leases';
import { harnessShort } from '../../shared/session-title';
import { Lanes, UNKNOWN_BUILDER, within, type BotContext, type NewEvent } from '../bots/context';
import type { BotLimits } from '../bots/limits';
import { AtWork } from '../bots/jobs';
import { checkoutState, isAncestor, projectBase } from '../bots/worktrees';
import { git } from '../git/exec';
import type { ReviewContext } from '../harness/types';
import { redactSecrets } from '../log';
import { errorMessage } from '../util/async';
import { samePath } from '../util/paths';
import { isShort, readMachine, StartOrder, type Waiting } from '../verification/schedule';
import { tuningOf } from '../verification/tuning';
import { AutoReviews, type RoleJob, routeDigest } from './auto';
import { checkBase, freshTip, movedBefore, runsOnEdit, type BaseResult, type Now } from './base';
import { decisionAfter, diagnosisLine, investigation, questionFile, questionKind, questionText, type AskUser, type Question } from './investigate';
import { startsReviewer } from './own-review';
import { hasPacket, leftAs, notReplaced, readHanded } from './recovery';
import { answersOf, keepsChecks, packetMark, repairPacket, seenRepair } from './repair';
import { fileOf, type Report } from './report';
import { independence, resolveRoleSession } from './roles';
import { askedOf, assistantModel, cutRun, hear, lastText, reviewerOn, reviewOf, ReviewRunner, saveResult, whyEnded, type Ending, type Reviewer, type Run as ReviewRun } from './run';
import { changedFiles, describeChange, ReviewCopies, ReviewHeld, type ReviewCopy } from './snapshot';
import { ReviewStore, UNCHANGED } from './store';

/** What a review needs of the jobs. */
export interface ReviewJobs {
  /** Nothing of it runs, waits or is on its way. */
  isQuiet(job: BotJob): boolean;
  /** It may be written to: nothing waits for the user first. */
  isOpenToMessages(job: BotJob): boolean;
  /** It has its place among the jobs that work at once, or there is one free. */
  hasRoom(job: BotJob): boolean;
  /** Somebody stopped it, or one of its sessions, and nothing began since. */
  isStopped(id: string): boolean;
  /** Counts one more automatic step. False once the job has used them up. */
  takeAutoTurn(id: string): Promise<boolean>;
  /** `now`: never kept for later, and not sent if this names a reason at the last moment. Throws `AtWork` if it can't go at once. */
  message(id: string, text: string, options: { mode: 'queue'; byUser: boolean; now: { against(): Promise<string | undefined>; signal: AbortSignal } }): Promise<string>;
  launchReady(botId: string): void;
}

/** What stands for one axis. `attempt`: its review, perhaps of an earlier commit that `why` says still counts. */
interface Standing { axis: ReviewAxis; attempt?: ReviewAttempt; why?: string }
/** What the user agreed to with a start. */
interface Allowed { repair: boolean; sendsTo: string; route: string; /** Absent: the user never confirmed any. */ criteria?: string[]; /** By a switch. It never goes past a limit. */ auto?: boolean; /** One investigation may start by itself. */ investigates?: boolean }
/** A commit its builder called ready. `stops`: how often its review had been stopped by then. */
type Handed = HandedOver & { stops: number };
type SentFinding = ReviewFinding & { axis: ReviewAxis };

/** What a merge has to wait for, or what the user has to decide first. Neither: the review is no reason against it. */
/** `keeps`: it goes on by itself after that wait, so it keeps its turn in the merge queue. */
export interface MergeHold { wait?: string; ask?: string; keeps?: boolean }

/** The one review of a job that runs. */
interface Run extends ReviewRun { jobId: string }

const newId = (prefix: 'scope' | 'cand' | 'rev' | 'find' | 'op' | 'base'): string => `${prefix}_${randomBytes(6).toString('hex')}`;
/** How long GitHub may take to test a pull request again before the user is asked. */
const RETEST_MS = 45 * 60_000;
const KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const TAKEN_BACK = 'Taken back before it was sent.';
const UNSURE = 'Git can’t tell what is uncommitted, so nothing was sent.';
const RESTARTED = 'Vocs Code closed during this review.';
const CUT_OFF = 'Vocs Code closed during this investigation.';
const REPAIR_CUT = 'Vocs Code closed during the repair, so it isn’t sent again. Once the builder has committed, start a review to have it checked.';
const REPAIR_UNKNOWN = 'Vocs Code closed while the findings were on their way, and the app can’t tell whether the builder got them. So they are not sent again by themselves.';
const ALL_STOPPED = 'You stopped all automation.';
/** How long the app waits at its end for what was just stopped to be saved. */
const CLOSE_MS = 3_000;
const NO_CRITERIA = 'No criteria were given to check it against.';
export const TARGET_MOVED = 'The branch this is to land on has moved since the job left it. input/target.patch shows what changed there that matters here, and source/ does not have it yet. Judge the commit as it will be together with that.';
const DONE_BEFORE = 'This commit has been reviewed already.';
const OWN_REVIEW = 'Its builder started a review of its own, so the app’s reviews of this job are paused. That way nothing is paid for twice.';
const UNCONFIRMED = 'You have confirmed no criteria for this job, so Spec did not run. A list in its task is only a suggestion until you do.';
const isConclusive = (attempt: ReviewAttempt | undefined): boolean => attempt?.status === 'passed' || attempt?.status === 'changes';
const NOT_ASKED = 'Automatic reviews were switched on before they covered an investigation, so none starts by itself. To include one per job, switch them off and on again.';
/** Reviews and investigations of a job: every session that is counted, stopped and put away. */
const sessionsOf = ({ attempts, investigations = [] }: Pick<ReviewState, 'attempts' | 'investigations'>, scopeId: string | undefined): (ReviewAttempt | Investigation)[] => [...attempts, ...investigations].filter((entry) => entry.scopeId === scopeId);
const isLive = (entry: ReviewAttempt | Investigation): boolean => 'findingId' in entry ? isLiveInvestigation(entry) : isLiveReview(entry);
/** Every session that was opened counts, whatever came of it. */
const usedOf = (state: Pick<ReviewState, 'attempts' | 'investigations'>, scopeId: string | undefined): number => sessionsOf(state, scopeId).filter((entry) => entry.sessionId || isLive(entry)).length;
const allUsed = (limit: number, left: number): string => (left ? `Only ${left} of the ${limit} review sessions of this job ${left === 1 ? 'is' : 'are'} left.` : `All ${limit} review sessions of this job are used.`);
const withCriteria = (brief: string, criteria: readonly string[]): string => `${brief}\n\n# Acceptance criteria\n\nSet by the user. They count where the task says something else.\n\n${criteria.map((text, at) => `- ${criterionId(at)}: ${text}`).join('\n')}\n`;
const short = (sha: string): string => sha.slice(0, 8);
/** The last answer of the same axis from an earlier round. Under other criteria than now, an answer of Spec is only history. */
function earlierOf({ attempts, candidates }: Pick<ReviewState, 'attempts' | 'candidates'>, { scopeId, axis, round, candidateId }: ReviewAttempt): ReviewAttempt | undefined {
  const briefOf = (id: string) => candidates.find((candidate) => candidate.id === id)?.brief;
  return attempts.findLast((entry) => entry.scopeId === scopeId && entry.axis === axis && entry.round < round && isAnswered(entry) && (axis !== 'spec' || briefOf(entry.candidateId) === briefOf(candidateId)));
}

export class ReviewService {
  readonly store: ReviewStore;
  private readonly copies: ReviewCopies;
  private readonly runner: ReviewRunner;
  /** Another review has the one place on this computer. */
  elsewhere: () => boolean = () => false;
  private readonly order = new StartOrder();
  /** Why nothing starts by itself right now, and what waits for that. */
  private short?: { why: string; ids: ReadonlySet<string> } | undefined;
  private readonly lanes = new Lanes();
  private run?: Run | undefined;
  /** Where each reviewed job's branch stands, as last seen. */
  private readonly heads = new Map<string, string>();
  /** What its sessions looked like when that was last asked. */
  private readonly looks = new Map<string, string>();
  /** How often each job's review was stopped. What was asked for before that is not started any more. */
  private readonly stops = new Map<string, number>();
  /** What each waiting review was asked for under, so one that a stop overtook while it was saved doesn't start. */
  private readonly admitted = new Map<string, number>();
  /** The packet that is on its way to a builder. */
  private readonly sending = new Map<string, AbortController>();
  /** Jobs in whose folder somebody else writes, and when to look again. */
  private readonly occupied = new Map<string, number>();
  /** Reviews whose kept report is gone or was changed. */
  private readonly lost = new Set<string>();
  /** Answers about moved targets. They are about commits, which never change. */
  private readonly moves = new Map<string, Promise<BaseResult>>();
  readonly auto: AutoReviews;
  /** The last commit each job handed over. */
  private readonly handed = new Map<string, Handed>();
  /** Stops, by job and with their reason, that count already and are not on file yet. */
  private readonly unsavedStops = new Map<string, string>();
  private readonly unsavedPauses = new Set<string>();
  /** Packets that were with a builder when the app closed. */
  private readonly before = new Set<string>();
  /** The jobs have not caught up with the last run yet, so nothing goes on. */
  private recovering = true;
  /** Tool calls that were already seen to start a reviewer. */
  private readonly ownReviews = new Set<string>();
  private timer?: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(
    private readonly ctx: BotContext,
    private readonly limits: BotLimits,
    private readonly jobs: ReviewJobs,
    private readonly tell: (news: NewEvent) => Promise<void>,
    /** Puts one question to the user as a card of the job's bot. False if that bot can have none. */
    private readonly askUser: (botId: string, ask: AskUser & { jobId: string }) => Promise<boolean>
  ) {
    this.store = new ReviewStore(ctx.deps.userData, ctx.deps.log);
    this.copies = new ReviewCopies(ctx.deps.userData);
    this.runner = new ReviewRunner(ctx, this.copies, () => this.closed);
    this.auto = new AutoReviews(ctx, this.store, (job, bot) => this.role(job, bot), (job) => this.builderRole(job));
  }

  private warn(what: string) { return (error: unknown) => this.ctx.deps.log('warn', `reviews: ${what}: ${errorMessage(error)}`); }

  private async update<T>(change: (draft: ReviewState) => T): Promise<T> {
    const result = await this.store.update(change);
    this.ctx.deps.changed();
    return result;
  }

  // ---- looking things up ----------------------------------------------------------------------

  private scopeOf(jobId: string): DeliveryScope | undefined { return this.store.current.scopes.find((scope) => scope.jobId === jobId); }
  private attemptsOf(scopeId: string): ReviewAttempt[] { return this.store.current.attempts.filter((attempt) => attempt.scopeId === scopeId); }
  private investigationsOf(scopeId: string | undefined): Investigation[] { return this.store.current.investigations?.filter((entry) => entry.scopeId === scopeId) ?? []; }
  /** A reviewer or an investigator of it waits or is at work. */
  private isBusy(scopeId: string | undefined): boolean { return sessionsOf(this.store.current, scopeId).some(isLive); }
  private used(scope: Pick<DeliveryScope, 'id'> | undefined): number { return usedOf(this.store.current, scope?.id); }
  private candidate(attempt: Pick<ReviewAttempt, 'candidateId'>): ReviewCandidate | undefined { return this.store.current.candidates.find(({ id }) => id === attempt.candidateId); }
  private findingsOf(attemptId: string): ReviewFinding[] { return this.store.current.findings.filter((finding) => finding.attemptId === attemptId); }
  private packetOf(scopeId: string): ReviewOperation | undefined { return this.store.current.operations.find((operation) => operation.scopeId === scopeId && operation.action === 'send-repair'); }
  private isPending = (operation: ReviewOperation | undefined): boolean => operation?.state === 'intent' || operation?.state === 'sent';

  /** A job's reviewer has the one place on this computer. */
  get isRunning(): boolean { return !!this.run; }

  /** Its reviewer is at work, so the job keeps its place. */
  holds(jobId: string): boolean { return this.run?.jobId === jobId; }

  /** A review or its repair is still to go on by itself, so nobody has to carry the job on. */
  isActive(jobId: string): boolean {
    const scope = this.scopeOf(jobId);
    return this.waitsForStart(jobId) || !!scope && (this.isBusy(scope.id) || this.isPending(this.packetOf(scope.id)) || !!this.repairDue(scope) || !!this.questionDue(scope));
  }

  /** The user paused it. Counts from the click on, saved or not. */
  isPaused(jobId: string): boolean { return this.unsavedPauses.has(jobId) || !!this.scopeOf(jobId)?.paused; }

  /** Something of it can go on without the user. */
  isGoing(jobId: string): boolean { return this.holds(jobId) || this.isActive(jobId) && !this.isPaused(jobId); }

  /** Under a stop of everything only what the user started since runs, and only from their click to its result. */
  private mayStart(attempt: Pick<ReviewAttempt, 'createdAt' | 'limited' | 'replaces'>): boolean {
    const stop = this.ctx.automation.view();
    return !stop || attempt.createdAt >= stop.at && !attempt.limited && !attempt.replaces;
  }

  private waitsForStart(jobId: string): boolean { const handed = this.handed.get(jobId); return !!handed && !handed.over; }

  /** Why the switch no longer allows what it once allowed. What the user started themselves needs none. */
  private forbids(scope: DeliveryScope, repair = false): string | undefined {
    if (!scope.auto) return undefined;
    const job = this.ctx.findJob(scope.jobId);
    if (!job) return 'The job is gone.';
    const { mode, why } = this.auto.of(job);
    return mode === 'off' || repair && mode !== 'repair' ? `Automatic ${mode === 'off' ? 'reviews are' : 'repair is'} off. ${why ?? ''}`.trim() : undefined;
  }

  private briefOf(scope: DeliveryScope, attempt: Pick<ReviewAttempt, 'candidateId'>): DeliveryScope['briefs'][number] | undefined { const revision = this.candidate(attempt)?.brief; return scope.briefs.find((brief) => brief.revision === revision); }
  private limitOf(scope: DeliveryScope | undefined): number { return REVIEW_LIMITS.sessions + (scope?.granted ?? 0); }

  /** What stands for each axis of the newest candidate, or of the newest one at this commit. */
  private standing(scope: DeliveryScope, head?: string): Standing[] {
    const attempts = this.attemptsOf(scope.id);
    const newest = attempts.findLast((attempt) => !head || this.candidate(attempt)?.head === head);
    const candidate = newest && this.candidate(newest);
    return REVIEW_AXES.map((axis) => {
      const own = attempts.findLast((attempt) => attempt.axis === axis && attempt.candidateId === candidate?.id);
      if (own) return { axis, attempt: own };
      const left = candidate?.notRun?.find((entry) => entry.axis === axis);
      const attempt = left?.attemptId ? attempts.find(({ id }) => id === left.attemptId) : undefined;
      const why = left?.why ?? (axis === 'spec' ? NO_CRITERIA : undefined);
      return { axis, ...(attempt ? { attempt } : {}), ...(why ? { why } : {}) };
    });
  }

  /** The reviews whose findings still have to go to the builder, in one packet: once all of them are over and, unless the user wants it sooner, have given an answer. */
  private repairDue(scope: DeliveryScope): ReviewAttempt[] | undefined {
    const last = this.attemptsOf(scope.id).at(-1);
    if (!scope.repair || this.forbids(scope, true) || this.packetOf(scope.id) || !last || last.round >= REVIEW_LIMITS.rounds) return undefined;
    const now = this.standing(scope).flatMap(({ attempt }) => attempt ?? []);
    if (this.isBusy(scope.id) || (!scope.partial && !now.every(isAnswered))) return undefined;
    const answered = now.filter(isAnswered);
    return this.toSend(answered.map(({ id }) => id)).length ? answered : undefined;
  }

  /** What these reviews want repaired. Two of them can use the same name for a finding, so then each gets one of its own. */
  private toSend(attemptIds: readonly string[]): SentFinding[] {
    const asking = this.store.current.attempts.filter(({ id, status }) => attemptIds.includes(id) && status === 'changes').map((attempt) => ({ attempt, findings: this.findingsOf(attempt.id).filter(({ actionable }) => actionable) })).filter(({ findings }) => findings.length);
    return asking.flatMap(({ attempt: { axis }, findings }) => findings.map((finding) => ({ ...finding, axis, ref: asking.length > 1 ? `${AXIS_WORDS[axis]}-${finding.ref}` : finding.ref })));
  }

  /** The finding as the builder had it: itself, or the one of the same name before a recheck named it again. */
  private answeredAs(attempt: ReviewAttempt, finding: ReviewFinding): ReviewFinding {
    if (finding.answer || finding.proof) return finding;
    const before = earlierOf(this.store.current, attempt);
    return (before && this.findingsOf(before.id).find(({ ref }) => ref === finding.ref)) ?? finding;
  }

  /** What can be looked into now, what is disputed first. Only about the commit the job is at. */
  private questions(scope: DeliveryScope): Question[] {
    const kinds = ['disputed', 'unclear', 'suspicion'];
    return this.standing(scope).flatMap(({ axis, attempt }) => {
      if (!attempt || !isAnswered(attempt) || this.lost.has(attempt.id) || this.candidate(attempt)?.head !== this.heads.get(scope.jobId)) return [];
      return this.findingsOf(attempt.id).flatMap((finding): Question[] => {
        const answered = this.answeredAs(attempt, finding);
        const kind = questionKind(finding, answered);
        return kind ? [{ finding, answered, axis, kind }] : [];
      });
    }).sort((one, other) => kinds.indexOf(one.kind) - kinds.indexOf(other.kind));
  }

  /**
   * The one question the app looks into by itself, once nothing else is left to do for the review. Only with a yes that
   * named an investigation, once per job, and for a suspicion only where it keeps the review from an answer.
   */
  private questionDue(scope: DeliveryScope): Question | undefined {
    const job = this.ctx.findJob(scope.jobId);
    if (!scope.investigates || !job || job.ended || this.unsavedStops.has(job.id) || this.isBusy(scope.id) || this.isPending(this.packetOf(scope.id)) || this.forbids(scope) || scope.auto && !this.auto.of(job).investigates) return undefined;
    const asked = this.investigationsOf(scope.id);
    if (asked.some(({ by }) => by === 'app') || this.used(scope) >= this.limitOf(scope) || this.outOfTurns(job)) return undefined;
    const found = this.questions(scope).find(({ kind, finding }) => !asked.some(({ findingId }) => findingId === finding.id) && (kind !== 'suspicion' || this.standing(scope).some(({ attempt }) => attempt?.id === finding.attemptId && attempt.status !== 'passed')));
    return found && !this.withdrawn(job.id) && !this.revoked(job) && !this.repairDue(scope) ? found : undefined;
  }

  views(): JobReview[] {
    const { scopes } = this.store.current;
    return scopes.flatMap((scope) => {
      const job = this.ctx.findJob(scope.jobId);
      if (!job) return [];
      const attempts = this.attemptsOf(scope.id);
      const packet = this.packetOf(scope.id);
      const due = this.repairDue(scope);
      const last = attempts.at(-1);
      const head = this.heads.get(job.id);
      const now = this.standing(scope);
      const covers = head && now.some(({ attempt }) => attempt) && now.every(({ axis, attempt }) => !attempt || !this.lost.has(attempt.id) && (this.candidate(attempt)?.head === head || this.lastCheck(attempt, head)?.redo.includes(axis) === false)) ? head : undefined;
      return [{
        jobId: job.id, repair: scope.repair, ...(this.isPaused(job.id) ? { paused: true } : {}), ...(this.short && sessionsOf(this.store.current, scope.id).some(({ id, status }) => status === 'queued' && this.short?.ids.has(id)) ? { waits: this.short.why } : {}), used: this.used(scope), most: this.limitOf(scope),
        axes: now.map(({ axis, attempt, why }) => { const base = attempt?.status === 'passed' ? this.baseLine(attempt, axis) : undefined; return { axis, ...(attempt ? { id: attempt.id } : {}), ...(why ? { why } : {}), ...(base ? { base } : {}) }; }),
        rounds: attempts.flatMap((attempt) => {
          const candidate = this.candidate(attempt);
          if (!candidate) return [];
          const { v: _v, scopeId: _scope, candidateId: _candidate, criteria, generation: _generation, manifest: _manifest, report: _report, corrected: _corrected, limited, replaces: _replaces, builderModel: _builder, createdAt: _created, ...shown } = attempt;
          const texts = this.briefOf(scope, attempt)?.criteria ?? [];
          const waiting = limited && attempt.status === 'queued' && attempt.sessionId ? this.ctx.deps.sessions.get(attempt.sessionId) : undefined;
          return [{ ...shown, ...(waiting ? { limit: this.limits.shownSession(waiting) } : {}), ...(criteria ? { criteria: criteria.map((entry) => ({ ...entry, text: texts.find((_, at) => criterionId(at) === entry.id) ?? '' })) } : {}), head: candidate.head, target: candidate.target, ...(this.lost.has(attempt.id) ? { unverifiable: true } : {}), findings: this.findingsOf(attempt.id).map((found) => {
            const { v: _version, attemptId: _attempt, ...finding } = found;
            const { id, proof, answer } = this.answeredAs(attempt, found);
            return { ...finding, ...(id !== found.id && (proof || answer) ? { earlier: { ...(proof ? { proof } : {}), ...(answer ? { answer } : {}) } } : {}) };
          }) }];
        }),
        ...this.viewOfQuestions(scope, job),
        ...(packet ? { repairing: { state: packet.state === 'done' ? 'answered' as const : packet.state === 'sent' ? 'sent' as const : packet.state === 'intent' ? 'waiting' as const : 'held' as const, ...(packet.detail ? { detail: packet.detail } : {}) } } : due ? { repairing: { state: 'waiting' as const } } : {}),
        ...(head && last && this.candidate(last)?.head !== head ? covers ? { covers } : { outdated: true } : {})
      }];
    });
  }

  private viewOfQuestions(scope: DeliveryScope, job: BotJob): Pick<JobReview, 'investigations' | 'questions' | 'questionsWait'> {
    const asked = this.investigationsOf(scope.id);
    const head = this.heads.get(job.id) ?? this.store.current.candidates.findLast(({ scopeId }) => scopeId === scope.id)?.head;
    const shown = asked.map(({ id, findingId, kind, question, by, status, detail, diagnosis, sessionId, settings, independence: family, limitations, limited, candidateId, brief }): JobInvestigation => {
      const waiting = limited && status === 'queued' && sessionId ? this.ctx.deps.sessions.get(sessionId) : undefined;
      return {
        id, findingId, kind, question, by, status, ...(detail ? { detail } : {}), ...(diagnosis ? { diagnosis } : {}), ...(sessionId ? { sessionId } : {}), ...(settings ? { settings } : {}), ...(family ? { independence: family } : {}), ...(limitations ? { limitations } : {}),
        ...(waiting ? { limit: this.limits.shownSession(waiting) } : {}), ...(this.candidate({ candidateId })?.head !== head || brief !== scope.briefs.at(-1)?.revision ? { outdated: true } : {}), ...(this.lost.has(id) ? { unverifiable: true } : {})
      };
    });
    const open = job.ended ? [] : this.questions(scope).map(({ finding: { id: findingId }, kind }) => ({ findingId, kind, ...(asked.some((entry) => entry.findingId === findingId) ? { again: true } : {}) }));
    const wait = open.length && scope.auto && !this.forbids(scope) && !this.auto.of(job).investigates ? NOT_ASKED : undefined;
    return { ...(shown.length ? { investigations: shown } : {}), ...(open.length ? { questions: open } : {}), ...(wait ? { questionsWait: wait } : {}) };
  }

  private lastCheck(attempt: ReviewAttempt, head?: string): BaseCheck | undefined { return this.store.current.baseChecks?.findLast((entry) => entry.candidateId === attempt.candidateId && (!head || entry.head === head)); }

  /** What the last look at the target branch means for this review. */
  private baseLine(attempt: ReviewAttempt, axis: ReviewAxis): string | undefined {
    const check = this.lastCheck(attempt);
    if (!check || check.newer || this.lost.has(attempt.id)) return undefined;
    const { from, to, redo, reason } = check;
    return redo.includes(axis) ? `Reviewed on ${from.name} ${short(from.sha)}. It has moved to ${short(to)}, so this has to be done again: ${reason}.`
      : `Reviewed on ${from.name} ${short(from.sha)}. Still valid on ${short(to)}: ${reason}.`;
  }

  // ---- starting -------------------------------------------------------------------------------

  /**
   * Finds out what the last run left. What the user took back ends first. Then each review is settled, goes on, or is
   * started once more, and nothing is sent again of which nobody can tell whether it was. `resume` lets it all begin.
   */
  async start(): Promise<void> {
    await this.store.load();
    if (this.store.problem) return;
    for (const entry of readHanded(this.store.current)) this.handed.set(entry.jobId, { ...entry, stops: 0 });
    await this.checkKept([...this.store.current.attempts, ...this.store.current.investigations ?? []]);
    for (const { jobId, builderSessionId } of this.store.current.scopes) {
      const job = this.ctx.findJob(jobId);
      if (!job) continue;
      // An older version of the app drops the builder and the next one can only guess it.
      if (job.builderSessionId !== builderSessionId && job.sessionIds.includes(builderSessionId)) await this.ctx.editJob(job.id, (draft) => { draft.builderSessionId = builderSessionId; });
      if (!job.ended) await this.lookAtHead(job);
    }
    for (const jobId of this.known()) {
      const why = this.isActive(jobId) && this.withdrawn(jobId);
      if (why) await this.stop(jobId, why).catch(this.warn(`${jobId} stop`));
    }
    await this.enforce().catch(this.warn('switches'));
    await this.reconcilePackets();
    const goOn = await this.reconcileReviews();
    const { sessions } = this.ctx.deps;
    for (const meta of sessions.list()) if (meta.bot?.role === 'review' && meta.bot.botId !== OWN_REVIEWS && !meta.archived && !goOn.has(meta.bot.attemptId)) await sessions.archiveForBot(meta.id).catch(this.warn(`${meta.id} of the last run`));
    await this.copies.clear([...this.store.current.attempts, ...this.store.current.investigations ?? []].flatMap(({ id }) => goOn.has(id) ? [] : id)).catch(this.warn('left-over copies'));
    this.ctx.deps.changed();
  }

  /** The jobs know by now what the last run left of them. */
  resume(): void {
    this.recovering = false;
    this.soon();
  }

  private known(): string[] { return [...new Set([...this.handed.keys(), ...this.store.current.scopes.map(({ jobId }) => jobId)])]; }

  /** Why nothing of this review may go on, whatever it was in the middle of. The app can have closed before its own stop was saved. */
  private withdrawn(jobId: string): string | undefined {
    const job = this.ctx.findJob(jobId);
    if (!job || job.ended) return 'The job ended.';
    if (this.ctx.automation.stopped) return ALL_STOPPED;
    const scope = this.scopeOf(jobId);
    const last = scope && this.attemptsOf(scope.id).at(-1);
    const asked = scope && this.investigationsOf(scope.id).findLast(isLiveInvestigation);
    return this.jobs.isStopped(jobId) && !asked?.afterStop && !(last && this.candidate(last)?.afterStop) ? 'The job was stopped.' : undefined;
  }

  /** Whether findings that were on their way arrived. */
  private async reconcilePackets(): Promise<void> {
    for (const packet of this.store.current.operations.filter((operation) => operation.action === 'send-repair' && this.isPending(operation))) {
      const scope = this.store.current.scopes.find(({ id }) => id === packet.scopeId);
      const builder = scope && this.ctx.deps.sessions.get(scope.builderSessionId);
      const arrived = packet.state === 'sent' || !!builder && hasPacket(await this.ctx.deps.sessions.transcript(builder.id), packet);
      if (!arrived) { await this.settlePacket(packet.id, 'held', REPAIR_UNKNOWN); continue; }
      this.before.add(packet.id);
      if (packet.state === 'intent') await this.settlePacket(packet.id, 'sent');
    }
  }

  /** Settles what each review came to. Returns those whose session and copy are still needed. */
  private async reconcileReviews(): Promise<Set<string>> {
    const goOn = new Set<string>();
    for (const attempt of this.store.current.attempts.filter(isLiveReview)) try {
      if (await this.reconcile(attempt)) goOn.add(attempt.id);
    } catch (error) {
      // Nobody knows then what became of it, so it is not among those that wait for a start.
      this.admitted.delete(attempt.id);
      this.warn(`${attempt.id} after the restart`)(error);
    }
    for (const one of this.store.current.investigations?.filter(isLiveInvestigation) ?? []) try {
      if (await this.reconcileInvestigation(one)) goOn.add(one.id);
    } catch (error) {
      this.admitted.delete(one.id);
      this.warn(`${one.id} after the restart`)(error);
    }
    return goOn;
  }

  /** Whether it goes on in the session it had. */
  private async reconcile(attempt: ReviewAttempt): Promise<boolean> {
    const { sessions } = this.ctx.deps;
    const scope = this.store.current.scopes.find(({ id }) => id === attempt.scopeId);
    const job = scope && this.ctx.findJob(scope.jobId);
    const candidate = this.candidate(attempt);
    const meta = attempt.sessionId ? sessions.get(attempt.sessionId) : undefined;
    const left = leftAs(attempt, meta, meta ? await sessions.transcript(meta.id) : []);
    const stops = this.stops.get(scope?.jobId ?? '') ?? 0;
    if (left.as === 'waits') { this.admitted.set(attempt.id, stops); return false; }
    const copy = left.as === 'cut' ? undefined : await this.copies.open(attempt.id, attempt.manifest);
    if (scope && candidate && meta && copy && left.as === 'limited') {
      if (left.limit) await this.limits.hit(meta, left.limit, () => undefined, left.at);
      await this.edit(attempt.id, (draft) => { Object.assign(draft, { status: 'queued', limited: true }); });
      this.admitted.set(attempt.id, stops);
      return true;
    }
    const criteria = scope && attempt.axis === 'spec' ? this.briefOf(scope, attempt)?.criteria?.length ?? 0 : 0;
    const done = meta && copy && left.as === 'answered' ? await this.runner.saidBefore(meta.id, { asked: reviewOf(attempt.axis, 1, criteria), copy }) : undefined;
    const head = job && !job.ended ? await this.lookAtHead(job) : undefined;
    if (scope && candidate && meta && done) {
      const run: Run = { jobId: scope.jobId, attemptId: attempt.id, sessionId: meta.id, sign: this.ctx.now(), halt: new AbortController(), over: true, ...(head === candidate.head ? {} : { cut: { status: 'stale' as const, detail: 'The job has had a new commit since this review.' } }) };
      await this.settle(run, attempt, scope, run.cut ?? { status: 'completed' }, done.report, done.said);
      return false;
    }
    await this.update((draft) => {
      const at = this.ctx.now();
      const entry = draft.attempts.find(({ id }) => id === attempt.id);
      if (!entry) return;
      Object.assign(entry, { status: 'interrupted', endedAt: at });
      delete entry.limited;
      for (const operation of draft.operations) if (operation.attemptId === entry.id && operation.action === 'start-review' && this.isPending(operation)) Object.assign(operation, { state: 'held', detail: RESTARTED, settledAt: at });
      const now = draft.scopes.find(({ id }) => id === attempt.scopeId);
      const no = !now || !job || job.ended || !candidate ? 'The job is gone.' : this.withdrawn(job.id) ?? this.forbids(now) ?? (head === candidate.head ? undefined : 'The job has another commit by now.') ?? notReplaced(draft, entry)
        ?? (this.outOfTurns(job) ? 'The job has used up its automatic turns.' : undefined) ?? (usedOf(draft, now.id) < this.limitOf(now) ? undefined : allUsed(this.limitOf(now), 0));
      if (no || !now) { entry.detail = `${RESTARTED} ${no ?? ''} Start it again if you still want it.`; return; }
      entry.detail = `${RESTARTED} It was started again by itself, once.`;
      const next: ReviewAttempt = { v: 1, id: newId('rev'), scopeId: entry.scopeId, candidateId: entry.candidateId, axis: entry.axis, round: entry.round, why: entry.why === 'base' ? 'base' : 'replacement', replaces: entry.id, generation: now.generation, status: 'queued', createdAt: at };
      draft.attempts.push(next);
      draft.operations.push({ v: 1, id: newId('op'), scopeId: now.id, attemptId: next.id, action: 'start-review', generation: now.generation, head: candidate?.head ?? '', state: 'intent', at });
      this.admitted.set(next.id, stops);
    });
    return false;
  }

  /** The same for an investigator. One that was cut off is started again once, and that one never. */
  private async reconcileInvestigation(asked: Investigation): Promise<boolean> {
    const { sessions } = this.ctx.deps;
    const scope = this.store.current.scopes.find(({ id }) => id === asked.scopeId);
    const job = scope && this.ctx.findJob(scope.jobId);
    const candidate = this.candidate(asked);
    const meta = asked.sessionId ? sessions.get(asked.sessionId) : undefined;
    const left = leftAs(asked, meta, meta ? await sessions.transcript(meta.id) : []);
    const stops = this.stops.get(scope?.jobId ?? '') ?? 0;
    if (left.as === 'waits') { this.admitted.set(asked.id, stops); return false; }
    const copy = left.as === 'cut' ? undefined : await this.copies.open(asked.id, asked.manifest);
    if (scope && candidate && meta && copy && left.as === 'limited') {
      if (left.limit) await this.limits.hit(meta, left.limit, () => undefined, left.at);
      await this.editInvestigation(asked.id, (draft) => { Object.assign(draft, { status: 'queued', limited: true }); });
      this.admitted.set(asked.id, stops);
      return true;
    }
    const done = meta && copy && left.as === 'answered' ? await this.runner.saidBefore(meta.id, { asked: investigation, copy }) : undefined;
    const head = job && !job.ended ? await this.lookAtHead(job) : undefined;
    if (scope && candidate && meta && done) {
      const run: Run = { jobId: scope.jobId, attemptId: asked.id, sessionId: meta.id, sign: this.ctx.now(), halt: new AbortController(), over: true };
      await this.settleInvestigation(run, asked, scope, { status: 'completed' }, done.report, done.said);
      return false;
    }
    await this.update((draft) => {
      const at = this.ctx.now();
      const entry = draft.investigations?.find(({ id }) => id === asked.id);
      if (!entry) return;
      Object.assign(entry, { status: 'interrupted', endedAt: at });
      delete entry.limited;
      const now = draft.scopes.find(({ id }) => id === asked.scopeId);
      const no = !now || !job || job.ended || !candidate ? 'The job is gone.' : this.withdrawn(job.id) ?? (entry.by === 'app' ? this.forbids(now) : undefined) ?? (head === candidate.head && entry.generation === now.generation ? undefined : 'It is about something else than what counts now.')
        ?? (entry.replaces ? 'It had been started again by itself once already.' : undefined) ?? (this.outOfTurns(job) ? 'The job has used up its automatic turns.' : undefined) ?? (usedOf(draft, now.id) < this.limitOf(now) ? undefined : allUsed(this.limitOf(now), 0));
      if (no) { entry.detail = `${CUT_OFF} ${no} Look into it again if you still want that.`; return; }
      entry.detail = `${CUT_OFF} It was started again by itself, once.`;
      const { v, scopeId, candidateId, findingId, kind, question, by, generation, brief, sendsTo, route, afterStop } = entry;
      const next: Investigation = { v, id: newId('rev'), scopeId, candidateId, findingId, kind, question, by, generation, brief, sendsTo, route, ...(afterStop ? { afterStop } : {}), status: 'queued', replaces: entry.id, createdAt: at };
      draft.investigations?.push(next);
      this.admitted.set(next.id, stops);
    });
    return false;
  }

  private async checkKept(attempts: readonly Pick<ReviewAttempt, 'id' | 'report'>[]): Promise<void> {
    for (const { id, report } of attempts) if (report && !this.lost.has(id) && await this.store.kept(report) === undefined) { this.lost.add(id); this.ctx.deps.changed(); }
  }

  /** Resolves once whatever was stopped or paused is on file, as far as that can be. */
  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    this.run?.halt.abort();
    // The same as at work: what has not gone out by now can go after the next start.
    for (const halt of this.sending.values()) halt.abort(new AtWork());
    this.run?.end?.({ status: 'failed' });
    if (this.store.problem) return;
    const until = Date.now() + CLOSE_MS;
    await within((async () => {
      // A packet that was about to go says first whether it did.
      while (this.sending.size && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
      await this.store.flush();
      await this.saveAgain();
      await this.store.flush();
    })(), CLOSE_MS);
  }

  /** What the user took back and could not be saved. */
  private async saveAgain(): Promise<void> {
    for (const [jobId, detail] of [...this.unsavedStops]) await this.saveStop(jobId, detail).catch(this.warn(`${jobId} stop`));
    for (const jobId of [...this.unsavedPauses]) await this.savePause(jobId, true).catch(this.warn(`${jobId} pause`));
  }

  /** Written into every change of what was handed over, and into nothing that is none. */
  private saveHanded(): Promise<unknown> { return this.update((draft) => this.putHanded(draft) ? undefined : UNCHANGED); }
  private putHanded(draft: ReviewState): boolean {
    const now = [...this.handed.values()].map(({ stops: _stops, ...entry }) => entry);
    if (JSON.stringify(draft.handed ?? []) === JSON.stringify(now)) return false;
    if (now.length) draft.handed = now; else delete draft.handed;
    return true;
  }
  private setHanded(jobId: string, entry: Handed | undefined): void {
    if (entry) this.handed.set(jobId, entry); else this.handed.delete(jobId);
    void this.saveHanded().catch(this.warn(`${jobId} handed over`));
  }

  /** Forgets reviews of jobs that are no longer listed. */
  async prune(): Promise<void> {
    if (this.store.problem) return;
    await this.forgetHanded();
    await this.auto.forget(({ scope, key }) => scope === 'job' && !this.ctx.findJob(key) || scope === 'bot' && !this.ctx.state.bots.some(({ id }) => id === key));
    // An older version that forgot a job left these.
    const orphan = ({ scopeId }: Investigation) => !this.store.current.scopes.some(({ id }) => id === scopeId);
    if (this.store.current.investigations?.some(orphan)) await this.store.update((draft) => { draft.investigations = draft.investigations?.filter((entry) => !orphan(entry)) ?? []; });
    const old = this.store.current.scopes.filter((scope) => !this.ctx.findJob(scope.jobId) && this.ctx.now() - scope.updatedAt > KEEP_MS);
    await this.store.forget(old.map(({ id }) => id));
  }

  private async forgetHanded(): Promise<void> {
    for (const jobId of [...this.handed.keys()]) if (!this.ctx.findJob(jobId)) this.handed.delete(jobId);
    await this.saveHanded();
  }

  /** The branch the job is on, or why nobody can tell. */
  private async headOf(job: BotJob): Promise<string> {
    const cwd = job.worktree?.path;
    if (!cwd) throw new ReviewHeld('This job has no worktree of its own.');
    const [head, branch] = await Promise.all([git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']), git(cwd, ['rev-parse', '--verify', `refs/heads/${job.worktree?.branch}^{commit}`])]);
    if (head.code !== 0 || branch.code !== 0) throw new ReviewHeld('Git can’t tell which commit this job is at.');
    if (head.stdout.trim() !== branch.stdout.trim()) throw new ReviewHeld('The job’s folder is at another commit than its branch.');
    return head.stdout.trim();
  }

  private async lookAtHead(job: BotJob): Promise<string | undefined> {
    try {
      const head = await this.headOf(job);
      if (this.heads.get(job.id) !== head) { this.heads.set(job.id, head); this.ctx.deps.changed(); }
      return head;
    } catch (error) {
      if (!(error instanceof ReviewHeld)) throw error;
      return undefined;
    }
  }

  /** What the reviewer runs on, with what the harness's own settings add for jobs, and who gets the code. Or why it can't run. */
  private async role(job: RoleJob, bot: Bot, role: ReviewAxis | 'investigator' = 'standards'): Promise<Reviewer> {
    const settings = this.ctx.deps.settings();
    const builder = this.ctx.builderOf(job);
    return reviewerOn(settings, resolveRoleSession(role, job, bot, settings), { who: 'This job', roots: [builder?.cwd ?? job.projectRoot, job.projectRoot], piRuntime: builder?.config.piRuntime });
  }

  /** The way what a repair needs would go: the builder's session keeps the model it was opened with. */
  private async builderRole(job: BotJob): Promise<Reviewer | undefined> {
    const config = this.ctx.builderOf(job)?.config;
    if (!config || !canReview(config.harness)) return undefined;
    return this.roleAs(job, config);
  }

  /** Of a session that exists: it keeps the harness and the model it was opened with. */
  private async roleAs(job: BotJob, config: SessionMeta['config'], role?: ReviewAxis | 'investigator'): Promise<Reviewer> {
    if (!canReview(config.harness)) throw new ReviewHeld('This harness can’t be reviewed on.');
    const { model: _chosen, ...bot } = this.ctx.bot(job.botId);
    const { jobHarness: _asked, ...own } = job;
    return this.role(own, { ...bot, harness: config.harness, ...(config.model ? { model: config.model } : {}) }, role);
  }

  /** Why an automatic repair would go another way than the user agreed to. */
  private async strays(job: BotJob, scope: DeliveryScope): Promise<string | undefined> {
    if (!scope.auto) return undefined;
    const role = await this.builderRole(job);
    return role && (role.held?.replace(' Not reviewed.', ' Nothing was sent.') ?? this.auto.unlike(job, { harness: role.harness, sendsTo: role.goesTo.name, route: routeDigest(role.goesTo.route) }, true));
  }

  /** What a click on Review would do right now. */
  async quote(jobId: string): Promise<ReviewQuote> { return (await this.assess(jobId)).quote; }

  /** `route`: a digest of the address that was looked at for it. Everything that follows is held to that one. */
  private async assess(jobId: string): Promise<{ quote: ReviewQuote; route: string }> {
    const job = this.ctx.job(jobId);
    const bot = this.ctx.bot(job.botId);
    const role = await this.role(job, bot);
    const scope = this.scopeOf(jobId);
    const attempts = scope ? this.attemptsOf(scope.id) : [];
    const answered = attempts.filter(isAnswered).at(-1);
    await this.checkKept(attempts);
    const used = this.used(scope);
    const left = Math.max(0, this.limitOf(scope) - used);
    const known = scope?.briefs.at(-1)?.criteria;
    const suggested = known ? [] : criteriaIn(job.brief);
    const { goesTo } = role;
    const route = routeDigest(goesTo.route);
    const quote: ReviewQuote = { jobId, harness: role.harness, ...askedOf(role), sendsTo: goesTo.name, agreement: '', round: answered ? answered.round + 1 : 1, used, sessions: { planned: Math.max(0, REVIEW_LIMITS.planned - used), most: left }, standards: true, criteria: known ?? suggested, ...(suggested.length ? { suggested: true } : {}), repairable: false };
    const held = (reason: string) => ({ route, quote: { ...quote, held: reason } });
    if (this.store.problem) return held(this.store.problem);
    if (job.ended) return held('This job has ended.');
    if (job.plain) return held('This project is a plain folder without Git, so there is no commit to review.');
    if (bot.archived) return held('Its bot is archived.');
    if (role.held) return held(role.held);
    if (!job.sessionIds.length) return held('This job has not started yet.');
    const builder = this.ctx.builderOf(job);
    if (!builder) return held(job.builderSessionId === UNKNOWN_BUILDER ? 'The app can’t tell which session built this, so nobody could answer the findings.' : 'The session that built this is gone, so nobody could answer the findings.');
    if (!canReview(builder.config.harness)) return held(`Waiting for a supported review session. The builder runs on ${harnessShort(builder.config.harness)}. Not reviewed.`);
    if (this.isBusy(scope?.id)) return held(attempts.some(isLiveReview) ? 'A review of this job is already under way.' : 'A finding of this job is being looked into.');
    if (this.isPending(this.packetOf(scope?.id ?? ''))) return held('The findings are with the builder. Its new commit is rechecked by itself.');
    if (!this.jobs.isQuiet(job)) return held('The job is still working, or something waits for it. Review it once it is done.');
    if (this.outOfTurns(job)) return held('The job has used up its automatic turns, and each reviewer counts as one. Write to the bot, then review it.');
    if (this.limits.blocksJob(job)) return held('A usage limit is reached. Try again once it resets.');
    try {
      const head = await this.headOf(job);
      const target = await projectBase(job.projectRoot, job.pr?.base);
      const again: string[] = [];
      if (scope && answered && target) {
        const own = this.standing(scope, head).filter(({ attempt }) => attempt);
        // Without a review of this very commit, one can still count for it: the target may be all that was taken in.
        for (const { axis, attempt } of own.length ? own : this.standing(scope)) if (attempt && isConclusive(attempt) && !this.lost.has(attempt.id)) {
          const criteria = this.briefOf(scope, attempt)?.criteria ?? [];
          const move = await this.weigh(attempt, { head, target: target.name, base: target.sha, brief: this.candidate(attempt)?.brief ?? 0 }, job);
          if (!move.newer) quote.round = answered.round;
          if (move.redo.includes(axis)) again.push(`${AXIS_WORDS[axis]} ${move.newer ? `has only seen the earlier commit ${short(this.candidate(attempt)?.head ?? '')}` : `has to look again, because ${target.name} moved: ${move.reason}`}.`);
          else if (axis === 'standards') quote.standards = false;
          else quote.judged = criteria;
        }
        if (this.candidate(answered)?.head === head) quote.round = answered.round;
      }
      if (again.length) quote.again = again;
      quote.repairable = quote.round < REVIEW_LIMITS.rounds && !this.packetOf(scope?.id ?? '');
      if (quote.round > REVIEW_LIMITS.rounds) return held(`Both review rounds of this job are used.`);
      const state = await checkoutState(job.worktree?.path ?? '');
      if (state.midOperation) return held('A merge or rebase is half done in the job’s folder.');
      if (!state.changed) return held('Git can’t tell whether everything is committed.');
      if (state.changed.length) return held(`Commit these first, or they would be left out: ${state.changed.slice(0, 5).join(', ')}${state.changed.length > 5 ? ` and ${state.changed.length - 5} more` : ''}.`);
      if (!target) return held('Git can’t find the branch this is to land on.');
      if (await isAncestor(job.projectRoot, head, target.sha)) return held('There is no commit to review yet.');
      const agreement = routeDigest(JSON.stringify([head, target.name, quote.harness, quote.model, quote.effort, quote.sendsTo, route, quote.round, attempts.length, role.piRuntime, again]));
      return { route, quote: { ...quote, head, agreement, target: target.name, ...(axesOf(quote, quote.criteria).length ? {} : { held: DONE_BEFORE, revisable: true }) } };
    } catch (error) {
      if (error instanceof ReviewHeld) return held(error.message);
      throw error;
    }
  }

  /** The user wants the commit they were shown reviewed. The same click twice is one review. */
  request(jobId: string, { head, agreement, repair, investigate, criteria, more }: { head: string; agreement: string; repair: boolean; investigate?: boolean; criteria?: string[]; more?: boolean }): Promise<string> {
    const stops = this.stops.get(jobId) ?? 0;
    return this.lanes.run(jobId, async () => {
      const running = this.attemptsOf(this.scopeOf(jobId)?.id ?? '').find(isLiveReview);
      if (running && this.candidate(running)?.head === head) return 'This review is already under way';
      const { quote, route } = await this.assess(jobId);
      if (quote.held && !quote.revisable) throw new Error(quote.held);
      if (quote.head !== head) throw new Error('The job has another commit by now. Look at the review again before you start it.');
      if (quote.agreement !== agreement) throw new Error('What this would start has changed since you saw it. Look at it again before you start it.');
      const wanted = criteria ? criteriaOf(criteria.join('\n')) : this.scopeOf(jobId)?.briefs.at(-1)?.criteria ?? [];
      const axes = axesOf(quote, wanted);
      if (!axes.length) throw new Error(DONE_BEFORE);
      // Past the limit only with the user's word, each time.
      if (axes.length > quote.sessions.most && !more) throw new Error(allUsed(this.limitOf(this.scopeOf(jobId)), quote.sessions.most));
      const waits = !!this.run;
      await this.enqueue(this.ctx.job(jobId), head, { round: quote.round, by: 'you', stops, axes, allowed: { repair, ...(repair && investigate ? { investigates: true } : {}), sendsTo: quote.sendsTo, route, criteria: wanted } });
      const handed = this.handed.get(jobId);
      if (handed && !handed.over) this.setHanded(jobId, { ...handed, over: true });
      return waits ? 'It starts once the other review is done' : 'Review started';
    });
  }

  // ---- by itself ------------------------------------------------------------------------------

  /**
   * The builder says that this commit is ready, and that is all it can say. Whether anything comes of it was decided by
   * the user before. Its turn still runs, so the review begins once that is over.
   */
  handOver(sessionId: string, commit: string): Promise<string> {
    const job = this.ctx.state.jobs.find((entry) => entry.builderSessionId === sessionId && !entry.ended);
    if (!job || this.ctx.builderOf(job)?.id !== sessionId) return Promise.reject(new Error('Only the session that builds a job can hand over its commit.'));
    const stops = this.stops.get(job.id) ?? 0;
    return this.lanes.run(job.id, async () => {
      const allowed = () => {
        if (this.ctx.automation.stopped) throw new Error('Nothing was handed over, because the user stopped all automation. Report as usual.');
        const { mode, why } = this.auto.of(job);
        if (mode === 'off') throw new Error(`Nothing was handed over, because automatic reviews are off. ${why ?? ''} Report as usual.`);
        if ((this.stops.get(job.id) ?? 0) !== stops || this.jobs.isStopped(job.id) || this.ctx.findJob(job.id)?.ended !== undefined) throw new Error('Nothing was handed over, because the job was stopped.');
      };
      allowed();
      const head = await this.headOf(job);
      if (!head.startsWith(commit.toLowerCase())) throw new Error(`Nothing was handed over: ${short(commit)} is not the commit this job’s branch is at. Commit your work, then hand over that commit.`);
      const scope = this.scopeOf(job.id);
      if (this.isPending(this.packetOf(scope?.id ?? ''))) return 'This commit answers the findings, so the app rechecks it by itself once your turn is over.';
      if (this.handed.get(job.id)?.head === head || this.store.current.candidates.some((entry) => entry.scopeId === scope?.id && entry.head === head)) return 'This commit was handed over already. It is not reviewed a second time.';
      const state = await checkoutState(job.worktree?.path ?? '');
      if (!state.changed || state.midOperation || state.changed.length) throw new Error(`Nothing was handed over: ${state.changed?.length ? `these are not committed yet: ${state.changed.slice(0, 5).join(', ')}` : 'Git can’t tell whether everything is committed'}.`);
      const target = await projectBase(job.projectRoot, job.pr?.base);
      if (!target || await isAncestor(job.projectRoot, head, target.sha)) throw new Error('Nothing was handed over: there is no change to review.');
      allowed();
      const handed: Handed = { v: 1, jobId: job.id, head, at: this.ctx.now(), stops };
      this.handed.set(job.id, handed);
      try { await this.saveHanded(); } catch (error) {
        if (this.handed.get(job.id) === handed) this.handed.delete(job.id);
        throw new Error(`Nothing was handed over: it could not be saved. ${errorMessage(error)}`, { cause: error });
      }
      this.soon();
      return `Commit ${short(head)} is handed over. End your turn with your report now. The app reviews it after that, and you hear from it only if something has to be repaired.`;
    });
  }

  /** Starts the review of a commit that was handed over, or says why there is none. */
  private async takeOver(jobId: string): Promise<void> {
    const handed = this.handed.get(jobId);
    const job = this.ctx.findJob(jobId);
    if (!handed || handed.over) return;
    const over = async (note?: string) => {
      if (this.handed.get(jobId) !== handed) return;
      this.setHanded(jobId, { ...handed, over: true, ...(note ? { note } : {}) });
      if (job && !job.ended && note) await this.tell({ botId: job.botId, jobId, key: `review:${jobId}`, title: `${jobId} · ${job.title}`, text: `The job handed over commit ${short(handed.head)}, and Vocs Code did not review it by itself. ${note} Its card shows this too. Start no other review for it unless the user asks.` });
    };
    if (!job || job.ended || handed.stops !== (this.stops.get(jobId) ?? 0)) { this.setHanded(jobId, undefined); return; }
    if (this.isPaused(jobId) || this.ctx.automation.stopped) return;
    const off = () => { const { mode, why } = this.auto.of(job); return mode === 'off' ? `Automatic reviews are off. ${why ?? ''}`.trim() : undefined; };
    if (off()) { await over(off()); return; }
    // Whatever the user or the job still has to do goes first, and so do other jobs.
    const ready = () => this.jobs.isQuiet(job) && this.jobs.hasRoom(job) && !this.limits.blocksJob(job);
    if (!ready()) return;
    const no = this.revoked(job)?.replace('nothing was sent', 'it was not reviewed') ?? (this.jobs.isOpenToMessages(job) ? undefined : 'The job waits for you.');
    if (no) { await over(no); return; }
    const { quote, route } = await this.assess(jobId);
    if (quote.held && !ready() || this.isBusy(this.scopeOf(jobId)?.id)) return;
    if (quote.held && !quote.revisable) { await over(quote.held); return; }
    if (quote.head !== handed.head) { await over('The job has a newer commit by now, which was not handed over.'); return; }
    const unlike = this.auto.unlike(job, { harness: quote.harness, sendsTo: quote.sendsTo, route });
    if (unlike) { await over(unlike); return; }
    const { mode, criteria, investigates } = this.auto.of(job);
    const brief = this.scopeOf(jobId)?.briefs.at(-1);
    // Only the user's own words, whichever they confirmed last.
    const confirmed = criteria && (!brief?.criteria || criteria.at > brief.at) ? criteria.list : brief?.criteria;
    const axes = axesOf(quote, confirmed ?? []);
    if (!axes.length) { await over(); return; }
    if (axes.length > quote.sessions.most) { await over(`${allUsed(this.limitOf(this.scopeOf(jobId)), quote.sessions.most)} Press Review to allow more.`); return; }
    try {
      await this.enqueue(job, handed.head, { round: quote.round, by: 'app', stops: handed.stops, axes, left: confirmed?.length ? [] : [{ axis: 'spec', why: UNCONFIRMED }], allowed: { auto: true, repair: mode === 'repair', ...(investigates ? { investigates } : {}), sendsTo: quote.sendsTo, route, ...(confirmed ? { criteria: confirmed } : {}) } });
      await over();
    } catch (error) {
      if (!(error instanceof ReviewHeld)) throw error;
      await over(error.message);
    }
  }

  autoQuote(scope: 'project' | 'job', key: string): Promise<AutoQuote> { return this.auto.quote(scope, key); }

  autoView(): AutoView | undefined {
    return this.auto.view((job, { shown, mode }) => {
      const handed = this.handed.get(job.id);
      const scope = this.scopeOf(job.id);
      const asked = scope?.auto ? this.attemptsOf(scope.id).findLast(({ settings }) => settings)?.settings : undefined;
      const names = shown.filter(({ harness }) => harness === asked?.harness).map(({ model }) => model ? `${model.provider}/${model.model}` : 'the harness’s own default');
      const model = asked?.asked.model ? `${asked.asked.model.provider}/${asked.asked.model.model}` : undefined;
      const note = handed?.note ?? (mode !== 'off' && model && names.length && !names.includes(model) ? `Its last review ran on ${model}. When you switched this on, it was ${[...new Set(names)].join(' or ')}.` : undefined);
      return { ...(note ? { note } : {}), ...(handed && !handed.over ? { waiting: true } : {}) };
    });
  }

  /** Whether the app reviews this job, and what its builder is told of that. */
  owns(job: BotJob): 'review' | 'repair' | undefined {
    const { mode } = this.auto.of(job);
    const bot = this.ctx.state.bots.find(({ id }) => id === job.botId);
    const harness = this.ctx.builderOf(job)?.config.harness ?? job.jobHarness ?? bot?.harness;
    return mode === 'off' || !harness || !canReview(harness) ? undefined : mode;
  }

  /** The user sets a switch. What it takes away is taken away at once, also from what waits or is on its way. */
  async setAuto(change: AutoChange, why?: string): Promise<void> {
    const saving = this.auto.change(change, why);
    const [saved] = await Promise.allSettled([saving, this.enforce()]);
    if (saved.status === 'rejected') throw saved.reason;
    // A yes that was saved can have been narrowed by nothing, but a commit in waiting may have to look again.
    this.ctx.deps.changed();
    this.soon();
  }

  /** Ends what the switches no longer allow. */
  private async enforce(): Promise<void> {
    const ids = new Set([...this.handed.keys(), ...this.store.current.scopes.flatMap(({ auto, jobId }) => auto ? [jobId] : [])]);
    await Promise.all([...ids].map(async (jobId) => {
      const job = this.ctx.findJob(jobId);
      const scope = this.scopeOf(jobId);
      if (!job || job.ended) return;
      const { mode, why } = this.auto.of(job);
      if (mode === 'off' && (this.waitsForStart(jobId) || scope?.auto && !this.isTheirs(scope))) await this.stop(jobId, why);
      else if (scope?.auto && scope.repair && mode !== 'repair') {
        this.sending.get(jobId)?.abort();
        await this.allowRepair(jobId, false);
      }
    }));
  }

  /** All that is under way is an investigation the user asked for. No switch is behind that one. */
  private isTheirs(scope: DeliveryScope): boolean { return this.investigationsOf(scope.id).some((entry) => isLiveInvestigation(entry) && entry.by === 'you') && !this.attemptsOf(scope.id).some(isLiveReview) && !this.isPending(this.packetOf(scope.id)); }

  /** The user stops the review of a job. None starts by itself after that, until they switch it on again. */
  async stopByUser(jobId: string): Promise<string> {
    const on = this.auto.of(this.ctx.job(jobId)).mode !== 'off';
    const off = on ? this.setAuto({ scope: 'job', key: jobId, mode: 'off' }, 'You stopped its review, so none starts by itself.') : undefined;
    const [said] = await Promise.all([this.stop(jobId), off]);
    return on ? 'Review stopped. This job is no longer reviewed by itself.' : said;
  }

  /** The user decides about the findings of this job. No by hand also narrows its switch. */
  async repairByUser(jobId: string, allow: boolean): Promise<string> {
    const narrowed = !allow && this.auto.of(this.ctx.job(jobId)).mode === 'repair' ? this.setAuto({ scope: 'job', key: jobId, mode: 'review' }) : undefined;
    const [said] = await Promise.all([this.allowRepair(jobId, allow), narrowed]);
    return said;
  }

  /** The user stopped one of the job's sessions. What they started by hand goes on, and nothing else. */
  builderStopped(jobId: string): void {
    const scope = this.scopeOf(jobId);
    if (this.waitsForStart(jobId) || scope?.auto && this.isActive(jobId) && !this.isTheirs(scope)) void this.stop(jobId, 'The job was stopped.').catch(this.warn(`${jobId} stop`));
  }

  /** A tool call of one of the job's own sessions. Says it once if that begins a review beside the app's. */
  saw(jobId: string, sessionId: string, item: Extract<TranscriptItem, { kind: 'tool' }>): void {
    const id = `${sessionId}:${item.id}`;
    const job = this.ctx.findJob(jobId);
    if (!job || job.ended || this.ownReviews.has(id) || !startsReviewer(item)) return;
    this.ownReviews.add(id);
    const on = this.auto.of(job).mode !== 'off';
    if (!on && !this.isActive(jobId)) return;
    const paused = on ? this.setAuto({ scope: 'job', key: jobId, mode: 'off' }, OWN_REVIEW) : undefined;
    void Promise.all([this.stop(jobId, OWN_REVIEW), paused]).catch(this.warn(`${jobId} pause`));
    const chat = this.ctx.state.bots.find(({ id: bot }) => bot === job.botId)?.chatSessionId;
    if (chat && this.ctx.deps.sessions.get(chat)) this.ctx.deps.sessions.note(chat, `“${job.title}”: ${OWN_REVIEW} You can switch them on again on the job’s card.`, 'warn');
  }

  /** Saves everything a review is bound to, before anything of it runs. */
  private async enqueue(job: BotJob, head: string, { round, by, stops, axes, left = [], allowed, base = false }: { /** The target moved, which is all this is for. */ base?: boolean; round: number; by: 'you' | 'app'; stops: number; axes: readonly ReviewAxis[]; left?: ReviewCandidate['notRun']; allowed?: Allowed }): Promise<void> {
    const target = await projectBase(job.projectRoot, job.pr?.base);
    const fork = target && await git(job.projectRoot, ['merge-base', target.sha, head]);
    const mergeBase = fork?.stdout.trim();
    if (!target || fork?.code !== 0 || !mergeBase) throw new ReviewHeld('Git can’t find where this job left its target branch.');
    const { changed, patchId, rulesDigest } = await describeChange(job.projectRoot, mergeBase, head, target.sha);
    if (!changed.length) throw new ReviewHeld('There is no change to review.');
    const builderSessionId = job.builderSessionId ?? '';
    const at = this.ctx.now();
    const before = this.scopeOf(job.id);
    const own = before ? this.standing(before, head) : [];
    // One of another commit is only left out here if it still counts for this one.
    const stands = new Map((before && !own.some(({ attempt }) => attempt) ? this.standing(before) : own).flatMap(({ axis, attempt }) => (attempt && isConclusive(attempt) ? [[axis, { attemptId: attempt.id }] as const] : [])));
    await this.update((draft) => {
      const now = this.ctx.findJob(job.id);
      if (!now || now.ended || (this.stops.get(job.id) ?? 0) !== stops) throw new ReviewHeld('It was stopped before it began.');
      if ((allowed ? allowed.auto : before?.auto) && this.auto.of(now).mode === 'off') throw new ReviewHeld('Automatic reviews were switched off before it began.');
      // Taken away meanwhile, it must not wait in here for the next yes.
      if (allowed?.auto) allowed = { ...allowed, repair: allowed.repair && this.auto.of(now).mode === 'repair' };
      if (by === 'app' && this.ctx.automation.stopped) throw new ReviewHeld(`${ALL_STOPPED} So it did not begin.`);
      if (base && sessionsOf(draft, before?.id).some(isLive)) throw new ReviewHeld('Another review of it has just begun.');
      let scope = draft.scopes.find((entry) => entry.jobId === job.id);
      if (!scope) draft.scopes.push(scope = { v: 1, id: newId('scope'), botId: job.botId, jobId: job.id, jobTitle: job.title, projectRoot: job.projectRoot, target: target.name, builderSessionId, generation: 1, repair: allowed?.repair === true, ...(allowed ? { sendsTo: allowed.sendsTo, route: allowed.route } : {}), ...(allowed?.auto ? { auto: true } : {}), ...(allowed?.investigates ? { investigates: true } : {}), briefs: [{ revision: 1, text: job.brief, at, ...(allowed?.criteria ? { criteria: allowed.criteria } : {}) }], createdAt: at, updatedAt: at });
      else {
        if (allowed) {
          if (allowed.repair !== scope.repair) scope.generation++;
          const { criteria, auto, investigates, ...rest } = allowed;
          Object.assign(scope, rest);
          if (auto) scope.auto = true; else delete scope.auto;
          if (investigates) scope.investigates = true; else delete scope.investigates;
          const last = scope.briefs.at(-1);
          if (!criteria) { /* Nobody was asked, so what is known stays. */ } else if (last && sameCriteria(last.criteria ?? [], criteria)) last.criteria = criteria;
          else scope.briefs.push({ revision: (last?.revision ?? 0) + 1, text: last?.text ?? job.brief, at, criteria });
        }
        delete scope.partial;
        // Whoever starts one wants it to run.
        if (by === 'you') { delete scope.paused; this.unsavedPauses.delete(job.id); }
        Object.assign(scope, { target: target.name, updatedAt: at });
      }
      const { id: scopeId, generation } = scope;
      const { revision: brief, criteria = [] } = scope.briefs.at(-1) ?? { revision: 1 };
      const over = usedOf(draft, scopeId) + axes.length - this.limitOf(scope);
      if (over > 0) {
        if (!allowed || allowed.auto) throw new ReviewHeld(allUsed(this.limitOf(scope), axes.length - over));
        scope.granted = (scope.granted ?? 0) + over;
      }
      let candidate = draft.candidates.find((entry) => entry.scopeId === scopeId && entry.head === head && entry.target.sha === target.sha && entry.shown === true && entry.mergeBase === mergeBase && entry.brief === brief && entry.rulesDigest === rulesDigest);
      if (!candidate) {
        const notRun = REVIEW_AXES.filter((axis) => !axes.includes(axis)).map((axis) => left.find((entry) => entry.axis === axis)
          ?? (axis === 'spec' && !criteria.length ? { axis, why: NO_CRITERIA } : { axis, why: DONE_BEFORE, ...stands.get(axis) }));
        draft.candidates.push(candidate = { v: 1, id: newId('cand'), scopeId, head, target: { name: target.name, sha: target.sha }, shown: true, mergeBase, patchId, brief, rulesDigest, by, at, ...(notRun.length ? { notRun } : {}) });
      }
      if (by === 'you' && this.jobs.isStopped(job.id)) candidate.afterStop = true;
      for (const axis of axes) {
        const again = draft.attempts.findLast((entry) => entry.scopeId === scopeId && entry.round === round && entry.axis === axis);
        const passed = before && this.standing(before).find((entry) => entry.axis === axis)?.attempt;
        const seen = passed && isConclusive(passed) ? draft.candidates.find(({ id }) => id === passed.candidateId) : undefined;
        // The same commit on another tip, or one that took that in. A second try of such a review is one too.
        const isMove = base || again?.why === 'base' && !isConclusive(again) || !!seen && passed?.round === round && seen.brief === brief && seen.target.sha !== target.sha && (seen.head === head || seen.mergeBase !== mergeBase);
        const revised = again && axis === 'spec' && draft.candidates.find(({ id }) => id === again.candidateId)?.brief !== brief;
        const attempt: ReviewAttempt = { v: 1, id: newId('rev'), scopeId, candidateId: candidate.id, axis, round, why: 'first', generation, status: 'queued', createdAt: at };
        attempt.why = isMove ? 'base' : revised ? 'criteria' : again ? 'replacement' : earlierOf(draft, attempt) ? 'recheck' : 'first';
        draft.attempts.push(attempt);
        this.admitted.set(attempt.id, stops);
        draft.operations.push({ v: 1, id: newId('op'), scopeId, attemptId: attempt.id, action: 'start-review', generation, head, state: 'intent', at });
      }
    });
    this.heads.set(job.id, head);
    this.soon();
  }

  // ---- going on -------------------------------------------------------------------------------

  /** Something changed that a review may have waited for. */
  soon(wait = this.ctx.waits.settleMs): void {
    if (this.timer || this.closed || this.recovering || this.store.problem || !this.store.current.scopes.length && !this.handed.size) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.lanes.run('look', () => this.look()).catch(this.warn('next step')).then(() => {
        // Some of what it waits for is only a matter of time and changes nothing the app hears of.
        if (this.unsavedStops.size || this.unsavedPauses.size || this.known().some((jobId) => this.isGoing(jobId))) this.soon(this.ctx.waits.settleMs * 4);
      });
    }, wait);
    this.timer.unref?.();
  }

  private async look(): Promise<void> {
    await this.saveAgain();
    for (const jobId of [...this.handed.keys()]) {
      if (this.closed) return;
      if (this.waitsForStart(jobId)) await this.lanes.run(jobId, () => this.takeOver(jobId)).catch(this.warn(`${jobId} automatic review`));
    }
    for (const scope of this.store.current.scopes) {
      if (this.closed) return;
      const job = this.ctx.findJob(scope.jobId);
      if (job && !job.ended) await this.follow(job);
      if (job && !job.ended) await this.lanes.run(job.id, () => this.goOn(job.id)).catch(this.warn(`${job.id} repair`));
      else if (this.isActive(scope.jobId)) await this.stop(scope.jobId, 'The job ended.');
    }
    if (this.run || this.closed) return;
    // Its reviewer is over, and what came of it could not be saved.
    if (this.store.current.attempts.some(({ status }) => status === 'running')) await this.update((draft) => {
      for (const attempt of draft.attempts) if (attempt.status === 'running') Object.assign(attempt, { status: 'interrupted', detail: 'Its result could not be saved. Start it again.', endedAt: this.ctx.now() });
    });
    if (this.elsewhere()) return;
    if (this.store.current.investigations?.some(({ status }) => status === 'running')) await this.update((draft) => {
      for (const one of draft.investigations ?? []) if (one.status === 'running') Object.assign(one, { status: 'interrupted', detail: 'Its answer could not be saved. Look into it again.', endedAt: this.ctx.now() });
    });
    const limited = tuningOf(this.store).limits;
    const mayGo = (attempt: ReviewAttempt | Investigation): boolean => {
      const job = attempt.status === 'queued' ? this.jobOfAttempt(attempt) : undefined;
      const scope = job && this.scopeOf(job.id);
      return !!job && !!scope && ('findingId' in attempt && attempt.by === 'you' || !this.forbids(scope)) && this.mayStart(attempt) && !this.isPaused(job.id) && this.admitted.get(attempt.id) === (this.stops.get(job.id) ?? 0) && this.jobs.isQuiet(job) && this.jobs.hasRoom(job);
    };
    const all = () => [...this.store.current.attempts, ...this.store.current.investigations ?? []];
    if (!limited) this.short = undefined;
    const turns = limited ? await this.inTurn(all().filter(mayGo)) : undefined;
    if (this.run || this.closed || this.elsewhere()) return;
    // As they are now: one of them can have been stopped meanwhile.
    const waiting = turns ? turns.flatMap((id) => all().find((entry) => entry.id === id) ?? []) : all();
    const next = waiting.find((attempt) => {
      const job = this.jobOfAttempt(attempt);
      // Asked last, since it takes the place it gives.
      return mayGo(attempt) && !!job && this.limits.takeReview(job, attempt.limited && attempt.sessionId ? this.ctx.deps.sessions.get(attempt.sessionId) : undefined);
    });
    const job = next && this.jobOfAttempt(next);
    if (!next || !job) return;
    if (limited) this.order.started(next.id, waiting.map((attempt) => this.asWaiting(attempt)));
    const run: Run = this.run = { attemptId: next.id, jobId: job.id, sign: this.ctx.now(), halt: new AbortController() };
    void ('findingId' in next ? this.investigate(run, next, job) : this.review(run, next, job)).catch(this.warn(`${job.id} review`)).finally(() => {
      this.run = undefined;
      this.ctx.deps.changed();
      this.jobs.launchReady(job.botId);
      this.soon();
    });
  }

  private asWaiting(entry: ReviewAttempt | Investigation): Waiting { return { id: entry.id, at: entry.createdAt, mine: ('findingId' in entry ? entry.by : this.candidate(entry)?.by) === 'you' }; }

  /** Their ids in the order they may start. While the computer is short of something, only what the user asked for. */
  private async inTurn(ready: readonly (ReviewAttempt | Investigation)[]): Promise<string[]> {
    const was = this.short?.why;
    const sorted = this.order.sort(ready.map((entry) => this.asWaiting(entry)));
    const why = sorted.some(({ mine }) => !mine) ? isShort(await (this.ctx.deps.machine ?? (() => readMachine(this.ctx.deps.userData)))()) : undefined;
    this.short = why ? { why, ids: new Set(sorted.flatMap(({ id, mine }) => mine ? [] : [id])) } : undefined;
    if (this.short?.why !== was) this.ctx.deps.changed();
    return sorted.flatMap(({ id, mine }) => mine || !why ? [id] : []);
  }

  /** Whether its branch moved, asked only once one of its sessions did something. */
  private async follow(job: BotJob): Promise<void> {
    const seen = JSON.stringify(this.ctx.sessionsOf(job).map(({ id, status, updatedAt }) => [id, status, updatedAt]));
    if (this.looks.get(job.id) === seen || !this.jobs.isQuiet(job)) return;
    this.looks.set(job.id, seen);
    await this.lookAtHead(job);
  }

  private jobOfAttempt(attempt: Pick<ReviewAttempt, 'scopeId'>): BotJob | undefined {
    const scope = this.store.current.scopes.find(({ id }) => id === attempt.scopeId);
    return scope && this.ctx.findJob(scope.jobId);
  }

  // ---- one review -----------------------------------------------------------------------------

  /** What bounds this session while its review runs. Nothing else ever starts one. */
  context(meta: SessionMeta): ReviewContext | undefined { return this.run?.sessionId === meta.id || this.run && !this.run.sessionId && meta.bot?.role === 'review' && meta.bot.attemptId === this.run.attemptId ? this.run.context : undefined; }

  private async review(run: Run, attempt: ReviewAttempt, job: BotJob): Promise<void> {
    const candidate = this.candidate(attempt);
    const scope = this.scopeOf(job.id);
    const bot = this.ctx.bot(job.botId);
    if (!candidate || !scope) return;
    let copy: ReviewCopy | undefined;
    let ending: Ending = { status: 'failed' };
    let report: Report | undefined;
    let said = '';
    const brief = this.briefOf(scope, attempt);
    const criteria = attempt.axis === 'spec' ? brief?.criteria ?? [] : [];
    const earlier = this.earlier(attempt);
    // Without a result of its own to go by, it is that reviewer's first look, whichever round it is.
    const round = earlier.earlier ? attempt.round : 1;
    const name = attempt.axis === 'spec' ? 'Spec ' : '';
    try {
      if (await this.lookAtHead(job) !== candidate.head) run.cut ??= { status: 'stale', detail: 'The job had another commit before this review began.' };
      const resumed = attempt.limited && attempt.sessionId ? this.ctx.deps.sessions.get(attempt.sessionId) : undefined;
      if (attempt.limited) {
        if (!resumed || resumed.archived) throw new ReviewHeld('The session it was to go on in is gone. Start it again.');
        run.sessionId = resumed.id;
      }
      const role = await (resumed ? this.roleAs(job, resumed.config, attempt.axis) : this.role(job, bot, attempt.axis));
      if (role.held || !canReview(role.harness)) throw new ReviewHeld(role.held ?? 'This harness can’t be reviewed on.');
      const { goesTo } = role;
      const unlike = scope.auto ? this.auto.unlike(job, { harness: role.harness, sendsTo: goesTo.name, route: routeDigest(goesTo.route) }) : undefined;
      if (unlike) throw new ReviewHeld(unlike);
      if (routeDigest(goesTo.route) !== scope.route) throw new ReviewHeld(`The code would now go to ${goesTo.name}${goesTo.name === scope.sendsTo ? ' at another address' : ''}, not to ${scope.sendsTo ?? 'whom you were shown'}. Start it again if that is all right.`);
      const matters = await movedBefore(job.projectRoot, candidate, candidate.target.sha);
      const there = matters ? matters.length ? matters : undefined : [];
      if (!run.cut && resumed && !(copy = await this.copies.open(attempt.id, attempt.manifest))) throw new ReviewHeld('The copy it was to go on in is gone or was changed. Start it again.');
      if (!run.cut && !resumed) copy = await this.copies.make({
        id: attempt.id, repo: job.projectRoot, outside: [job.projectRoot, ...(job.worktree ? [job.worktree.path] : [])], head: candidate.head, mergeBase: candidate.mergeBase, brief: criteria.length ? withCriteria(brief?.text ?? job.brief, criteria) : brief?.text ?? job.brief,
        ...earlier, target: { sha: candidate.target.sha, ...(there ? { moved: there } : {}) }
      });
      if (copy && !run.cut && !this.closed) {
        // One that goes on has taken its turn already.
        if (!resumed && !await this.jobs.takeAutoTurn(job.id)) throw new ReviewHeld('The job has used up its automatic turns. Write to the bot, then review it.');
        ({ ending, report, said } = await this.runner.read(run, {
          attempt, asked: reviewOf(attempt.axis, round, criteria.length), role, copy, ...(resumed ? { resume: resumed.id } : {}), ...(there ? { also: TARGET_MOVED } : {}), title: `${job.title} · ${name}${round > 1 ? 'recheck' : 'review'}`, projectRoot: job.projectRoot,
          tag: { botId: bot.id, role: 'review', jobId: job.id, attemptId: attempt.id }, from: { name: bot.name, title: job.title }, edit: (change) => this.edit(attempt.id, change),
          watch: () => { void this.lookAtHead(job).then((head) => { if (head) this.moved(job.id, head); }).catch(this.warn(`${job.id} commit`)); }
        }));
      }
    } catch (error) {
      ending = { status: 'failed', error: errorMessage(error) };
    }
    if (this.closed) return; // The next start finds it as it is.
    if (ending.status === 'failed' && ending.limit && await this.waitOut(run, ending.limit).catch((error: unknown) => { this.warn(`${job.id} limit`)(error); return false; })) return;
    try {
      // As late as can be: what was reviewed has to be what the job is at when the result counts.
      if (report && await this.lookAtHead(job) !== candidate.head) run.cut ??= { status: 'stale', detail: 'The job got a new commit during this review.' };
      if (run.cut) ending = run.cut;
      await this.settle(run, attempt, scope, ending, ending.status === 'completed' ? report : undefined, said);
    } finally {
      // Not before its result is on file: if the app closes until then, the next start reads it from these.
      if (!this.closed) await this.runner.putAway(run, copy?.id ?? (attempt.limited ? attempt.id : undefined));
    }
  }

  /** A usage limit cut it off, so it waits with its session and its copy, and gives its place away. Not one that was to end anyway. */
  private async waitOut(run: Run, limit: UsageLimit): Promise<boolean> {
    const meta = run.sessionId ? this.ctx.deps.sessions.get(run.sessionId) : undefined;
    if (!meta || meta.archived) return false;
    await this.limits.hit(meta, limit, () => undefined);
    const waits = await this.update((draft) => {
      const entry = [...draft.attempts, ...draft.investigations ?? []].find(({ id }) => id === run.attemptId);
      if (run.cut || entry?.status !== 'running') return false;
      Object.assign(entry, { status: 'queued', limited: true });
      return true;
    });
    if (waits) delete run.context;
    return waits;
  }

  private edit(id: string, change: (attempt: ReviewAttempt) => void): Promise<void> { return this.update((draft) => { for (const attempt of draft.attempts) if (attempt.id === id) change(attempt); }); }

  /** What the recheck gets: the findings of the same axis's review before it, with what became of them. Nothing of the other axis. */
  private earlier(attempt: ReviewAttempt): { earlier?: { findings: string; head: string } } {
    const before = earlierOf(this.store.current, attempt);
    const head = before && this.candidate(before)?.head;
    if (!before || !head) return {};
    return { earlier: { head, findings: JSON.stringify(this.findingsOf(before.id).map(({ ref, classification, fails, impact, location, expected, observed, path, test, proof, answer }) => ({
      id: ref, classification, ...(fails ? { fails } : {}), impact, location, expected, observed, path, test, ...(proof ? { seenByTheApp: { state: proof.state, detail: proof.detail } } : {}), ...(answer ? { authorSays: answer } : {})
    })), null, 2) } };
  }

  onEvent(meta: SessionMeta, event: SessionEvent): void {
    const { run } = this;
    if (!run || run.sessionId !== meta.id) return;
    // What it finds out about a limit counts for everybody on that account.
    if (event.type === 'status' && event.status === 'running') this.limits.began(meta.id);
    else if (event.type === 'item.upsert' && (event.item.kind === 'tool' || event.item.kind === 'turn' && event.item.status === 'completed')) this.limits.worked(meta);
    hear(run, event, this.ctx.now());
  }

  /** The job is at another commit now, so a review of an older one is only history. */
  private moved(jobId: string, head: string): void {
    const { run } = this;
    const attempt = run?.jobId === jobId ? [...this.store.current.attempts, ...this.store.current.investigations ?? []].find(({ id }) => id === run.attemptId) : undefined;
    if (run && attempt && this.candidate(attempt)?.head !== head) cutRun(run, { status: 'stale', detail: `The job got a new commit during this ${'findingId' in attempt ? 'investigation' : 'review'}.` });
  }

  private async settle(run: Run, attempt: ReviewAttempt, scope: DeliveryScope, came: Ending, found: Report | undefined, said: string): Promise<void> {
    const { sessions } = this.ctx.deps;
    const meta = run.sessionId ? sessions.get(run.sessionId) : undefined;
    if (came.status === 'failed' && came.limit && meta) await this.limits.hit(meta, came.limit, () => undefined);
    const model = run.sessionId ? assistantModel(await sessions.transcript(run.sessionId)) : undefined;
    const builder = sessions.get(scope.builderSessionId);
    const builderModel = builder && assistantModel(await sessions.transcript(builder.id));
    const kept = said ? await this.store.keep(redactSecrets(said)) : undefined;
    await this.update((draft) => { saveResult(draft, run, { ending: came, report: found, model, builderModel, kept, at: this.ctx.now(), findingId: () => newId('find') }); });
    const job = this.ctx.findJob(scope.jobId);
    if (job && !job.ended) await this.lookAtHead(job);
    const head = this.candidate(attempt)?.head;
    const auto = !!this.scopeOf(scope.jobId)?.auto;
    // The user watches what they started. Nobody may be watching this one, so its bot carries on from the result.
    if (job && !job.ended && head) await this.tell({
      botId: job.botId, jobId: job.id, key: `review:${job.id}`, title: `${job.id} · ${job.title}`, ...(!auto || this.isActive(job.id) || run.cut?.status === 'stopped' ? { quiet: true } : {}),
      text: `${auto ? `Vocs Code reviewed commit ${short(head)} by itself, as the user switched on.` : `The user had Vocs Code review commit ${short(head)}.`} Result: ${this.outcome(scope)}. ${INDEPENDENCE_WORDS[independence(builderModel, model)]}, advice only. Vocs Code handles what follows from it, so start no other review or repair for it unless the user asks.${this.nextStep(scope)}`
    });
  }

  /** What the bot may have the job do now, with the rights it has anyway. Pushing before this would restart the checks for nothing. */
  private nextStep(scope: DeliveryScope): string {
    if (this.isActive(scope.jobId)) return ' It is not over yet, so nothing is to be pushed.';
    const now = this.standing(scope).flatMap(({ attempt }) => attempt ?? []);
    if (now.some(({ status }) => status === 'changes')) return `${this.sides(scope)} Findings are left and nothing goes back to the builder by itself, so have nothing pushed. Tell the user what is left and let them choose: go on with it, a draft pull request that lists the findings, or stop.`;
    return now.length && now.every(({ status }) => status === 'passed') ? ' If this commit is not in a pull request yet, have the job write the description first and then push once.' : '';
  }

  /** Of every axis at once, since this replaces what the bot was told of the one before. */
  private outcome(scope: DeliveryScope): string {
    const now = this.standing(scope);
    const word = ({ attempt, why }: Standing): string => {
      if (!attempt) return `not reviewed (${(why ?? 'nobody asked for it').replace(/\.$/, '')})`;
      const found = this.findingsOf(attempt.id).length;
      return `${STATUS_WORDS[attempt.status]}${found ? `, ${found} finding${found === 1 ? '' : 's'}` : ''}`;
    };
    const [only, ...others] = now.filter(({ attempt }) => attempt);
    return only && !others.length && only.axis === 'standards' ? word(only) : now.map((entry) => `${AXIS_WORDS[entry.axis]}: ${word(entry)}`).join('; ');
  }

  // ---- looking into one finding ---------------------------------------------------------------

  /** What looking into this finding would do right now. */
  async questionQuote(jobId: string, findingId: string): Promise<InvestigationQuote> { return (await this.assessQuestion(jobId, findingId)).quote; }

  private async assessQuestion(jobId: string, findingId: string): Promise<{ quote: InvestigationQuote; route: string; question?: Question }> {
    const job = this.ctx.job(jobId);
    const bot = this.ctx.bot(job.botId);
    const scope = this.scopeOf(jobId);
    if (!job.ended) await this.lookAtHead(job);
    const finding = this.store.current.findings.find(({ id }) => id === findingId);
    if (!scope || !finding || !this.attemptsOf(scope.id).some(({ id }) => id === finding.attemptId)) throw new Error('This job has no such finding.');
    const question = this.questions(scope).find((entry) => entry.finding.id === findingId);
    const role = await this.role(job, bot, 'investigator');
    const route = routeDigest(role.goesTo.route);
    const used = this.used(scope);
    const asked = this.investigationsOf(scope.id);
    const head = this.heads.get(jobId);
    const quote: InvestigationQuote = {
      jobId, finding: findingId, ref: finding.ref, question: questionText({ finding }), harness: role.harness, ...askedOf(role), sendsTo: role.goesTo.name, used, sessions: { planned: Math.max(0, REVIEW_LIMITS.planned - used), most: Math.max(0, this.limitOf(scope) - used) }, ...(head ? { head } : {}),
      ...(asked.some((entry) => entry.findingId === findingId) ? { again: true } : {}), agreement: routeDigest(JSON.stringify([findingId, head, role.harness, askedOf(role), role.goesTo.name, route, role.piRuntime, used, asked.length, scope.generation]))
    };
    const held = this.store.problem ?? (job.ended ? 'This job has ended.' : bot.archived ? 'Its bot is archived.' : role.held?.replace(' Not reviewed.', ' Nobody looked into it.')) ?? (this.isBusy(scope.id) ? 'A review of this job is already under way.' : this.isPending(this.packetOf(scope.id)) ? 'The findings are with the builder.' : undefined)
      ?? (question ? undefined : 'There is nothing to look into here any more: the job has another commit, or the described test has decided it.') ?? (this.jobs.isQuiet(job) ? undefined : 'The job is still working, or something waits for it.')
      ?? (this.outOfTurns(job) ? 'The job has used up its automatic turns, and an investigator counts as one. Write to the bot first.' : undefined) ?? (this.limits.blocksJob(job) ? 'A usage limit is reached. Try again once it resets.' : undefined);
    return { quote: { ...quote, ...(held ? { held } : {}) }, route, ...(question ? { question } : {}) };
  }

  /** The user wants this finding looked into. The same click twice is one session. */
  requestInvestigation(jobId: string, { finding, agreement, more }: { finding: string; agreement: string; more?: boolean }): Promise<string> {
    const stops = this.stops.get(jobId) ?? 0;
    return this.lanes.run(jobId, async () => {
      const scope = this.scopeOf(jobId);
      if (scope && this.investigationsOf(scope.id).some((entry) => isLiveInvestigation(entry) && entry.findingId === finding)) return 'This is being looked into already';
      const { quote, route, question } = await this.assessQuestion(jobId, finding);
      if (quote.held || !question || !scope) throw new Error(quote.held ?? 'There is nothing to look into.');
      if (quote.agreement !== agreement) throw new Error('What this would start has changed since you saw it. Look at it again before you start it.');
      if (!quote.sessions.most && !more) throw new Error(allUsed(this.limitOf(scope), 0));
      const waits = !!this.run;
      await this.addInvestigation(this.ctx.job(jobId), scope, question, { by: 'you', stops, sendsTo: quote.sendsTo, route });
      return waits ? 'It starts once the other review is done' : 'A fresh session looks into it';
    });
  }

  /** By itself, on the word the user gave for this. */
  private async lookInto(scope: DeliveryScope, job: BotJob, question: Question): Promise<void> {
    await this.addInvestigation(job, scope, question, { by: 'app', stops: this.stops.get(job.id) ?? 0, sendsTo: scope.sendsTo ?? '', route: scope.route ?? '' });
  }

  /** Saved before anything of it runs, with all it is bound to. */
  private async addInvestigation(job: BotJob, scope: DeliveryScope, { finding, kind }: Question, { by, stops, sendsTo, route }: { by: 'you' | 'app'; stops: number; sendsTo: string; route: string }): Promise<void> {
    const candidateId = this.store.current.attempts.find(({ id }) => id === finding.attemptId)?.candidateId ?? '';
    await this.update((draft) => {
      const now = draft.scopes.find(({ id }) => id === scope.id);
      if (!now || (this.stops.get(job.id) ?? 0) !== stops || this.ctx.findJob(job.id)?.ended !== undefined) throw new ReviewHeld('It was stopped before it began.');
      if (by === 'app' && !this.questionDue(now)) throw new ReviewHeld('It is no longer looked into by itself.');
      if (sessionsOf(draft, now.id).some(isLive)) throw new ReviewHeld('Another review of it has just begun.');
      const over = usedOf(draft, now.id) + 1 - this.limitOf(now);
      if (over > 0) now.granted = (now.granted ?? 0) + over;
      if (by === 'you') { delete now.paused; this.unsavedPauses.delete(job.id); }
      const at = this.ctx.now();
      now.updatedAt = at;
      const one: Investigation = { v: 1, id: newId('rev'), scopeId: now.id, candidateId, findingId: finding.id, kind, question: questionText({ finding }), by, generation: now.generation, brief: now.briefs.at(-1)?.revision ?? 1, sendsTo, route, status: 'queued', ...(by === 'you' && this.jobs.isStopped(job.id) ? { afterStop: true } : {}), createdAt: at };
      (draft.investigations ??= []).push(one);
      this.admitted.set(one.id, stops);
    });
    this.soon();
  }

  private editInvestigation(id: string, change: (one: Investigation) => void): Promise<void> { return this.update((draft) => { for (const one of draft.investigations ?? []) if (one.id === id) change(one); }); }

  /** Whether an answer to it still counts: for the commit, the criteria and the permission it was asked under. */
  private staleWhy(asked: Investigation, scope: DeliveryScope | undefined, head: string | undefined): string | undefined {
    if (head !== this.candidate(asked)?.head) return 'The job has had a new commit since this was asked.';
    return scope?.generation !== asked.generation || scope.briefs.at(-1)?.revision !== asked.brief ? 'What is allowed or asked for has changed since this was asked.' : undefined;
  }

  private async investigate(run: Run, asked: Investigation, job: BotJob): Promise<void> {
    const candidate = this.candidate(asked);
    const scope = this.scopeOf(job.id);
    const bot = this.ctx.bot(job.botId);
    const finding = this.store.current.findings.find(({ id }) => id === asked.findingId);
    const attempt = this.store.current.attempts.find(({ id }) => id === finding?.attemptId);
    if (!candidate || !scope) return;
    let copy: ReviewCopy | undefined;
    let came: { ending: Ending; report?: Diagnosis | undefined; said: string } = { ending: { status: 'failed' }, said: '' };
    try {
      const old = this.staleWhy(asked, scope, await this.lookAtHead(job));
      if (old) run.cut ??= { status: 'stale', detail: old };
      const resumed = asked.limited && asked.sessionId ? this.ctx.deps.sessions.get(asked.sessionId) : undefined;
      if (asked.limited) {
        if (!resumed || resumed.archived) throw new ReviewHeld('The session it was to go on in is gone.');
        run.sessionId = resumed.id;
      }
      const role = await (resumed ? this.roleAs(job, resumed.config, 'investigator') : this.role(job, bot, 'investigator'));
      if (role.held || !canReview(role.harness)) throw new ReviewHeld(role.held?.replace(' Not reviewed.', ' Nobody looked into it.') ?? 'This harness can’t be reviewed on.');
      const { goesTo } = role;
      const unlike = asked.by === 'app' && scope.auto ? this.auto.unlike(job, { harness: role.harness, sendsTo: goesTo.name, route: routeDigest(goesTo.route) }) : undefined;
      if (unlike) throw new ReviewHeld(unlike);
      if (routeDigest(goesTo.route) !== asked.route) throw new ReviewHeld(`The code would now go to ${goesTo.name}${goesTo.name === asked.sendsTo ? ' at another address' : ''}, not to ${asked.sendsTo || 'whom you were shown'}. Look into it again if that is all right.`);
      if (!finding || !attempt) throw new ReviewHeld('The finding is gone.');
      const matters = await movedBefore(job.projectRoot, candidate, candidate.target.sha);
      const there = matters ? matters.length ? matters : undefined : [];
      const brief = this.briefOf(scope, asked);
      if (!run.cut && resumed && !(copy = await this.copies.open(asked.id, asked.manifest))) throw new ReviewHeld('The copy it was to go on in is gone or was changed.');
      if (!run.cut && !resumed) copy = await this.copies.make({
        id: asked.id, repo: job.projectRoot, outside: [job.projectRoot, ...(job.worktree ? [job.worktree.path] : [])], head: candidate.head, mergeBase: candidate.mergeBase,
        brief: brief?.criteria?.length ? withCriteria(brief.text, brief.criteria) : brief?.text ?? job.brief, target: { sha: candidate.target.sha, ...(there ? { moved: there } : {}) },
        question: questionFile({ finding, answered: this.answeredAs(attempt, finding), axis: attempt.axis, kind: asked.kind }, candidate)
      });
      if (copy && !run.cut && !this.closed) {
        if (!resumed && !await this.jobs.takeAutoTurn(job.id)) throw new ReviewHeld('The job has used up its automatic turns. Write to the bot first.');
        came = await this.runner.read(run, {
          attempt: asked, asked: investigation, role, copy, ...(resumed ? { resume: resumed.id } : {}), title: `${job.title} · investigation of ${finding.ref}`, projectRoot: job.projectRoot,
          tag: { botId: bot.id, role: 'review', jobId: job.id, attemptId: asked.id }, from: { name: bot.name, title: job.title }, edit: (change) => this.editInvestigation(asked.id, change),
          watch: () => { void this.lookAtHead(job).then((head) => { if (head) this.moved(job.id, head); }).catch(this.warn(`${job.id} commit`)); }
        });
      }
    } catch (error) {
      came = { ending: { status: 'failed', error: errorMessage(error) }, said: '' };
    }
    if (this.closed) return; // The next start finds it as it is.
    const { ending } = came;
    if (ending.status === 'failed' && ending.limit && await this.waitOut(run, ending.limit).catch((error: unknown) => { this.warn(`${job.id} limit`)(error); return false; })) return;
    try {
      await this.settleInvestigation(run, asked, scope, ending, ending.status === 'completed' ? came.report : undefined, came.said);
    } finally {
      if (!this.closed) await this.runner.putAway(run, copy?.id ?? (asked.limited ? asked.id : undefined));
    }
  }

  private async settleInvestigation(run: Run, asked: Investigation, scope: DeliveryScope, came: Ending, found: Diagnosis | undefined, said: string): Promise<void> {
    const { sessions } = this.ctx.deps;
    const meta = run.sessionId ? sessions.get(run.sessionId) : undefined;
    if (came.status === 'failed' && came.limit && meta) await this.limits.hit(meta, came.limit, () => undefined);
    const model = run.sessionId ? assistantModel(await sessions.transcript(run.sessionId)) : undefined;
    const builder = sessions.get(scope.builderSessionId);
    const builderModel = builder && assistantModel(await sessions.transcript(builder.id));
    const kept = said ? await this.store.keep(redactSecrets(said)) : undefined;
    const job = this.ctx.findJob(scope.jobId);
    const head = job && !job.ended ? await this.lookAtHead(job) : undefined;
    const done = await this.update((draft) => {
      const entry = draft.investigations?.find(({ id }) => id === asked.id);
      if (!entry) return undefined;
      const old = this.staleWhy(asked, draft.scopes.find(({ id }) => id === scope.id), head);
      // A stop until now stands, whatever it found out.
      const ending: Ending = run.cut ?? (found && old ? { status: 'stale', detail: old } : came);
      const status = ending.status === 'stopped' || ending.status === 'stale' ? ending.status : found ? 'answered' : 'interrupted';
      const detail = status === 'answered' ? undefined : whyEnded(ending);
      Object.assign(entry, { status, endedAt: this.ctx.now(), independence: independence(builderModel, model), ...(detail ? { detail } : {}), ...(builderModel ? { builderModel } : {}), ...(kept ? { report: kept } : {}), ...(found && status !== 'stopped' ? { diagnosis: found } : {}) });
      delete entry.limited;
      if (entry.settings && model) entry.settings.reported = { model };
      return structuredClone(entry);
    });
    if (!done || !job || job.ended) return;
    const answered = done.status === 'answered' && done.diagnosis;
    const finding = this.store.current.findings.find(({ id }) => id === asked.findingId);
    const attempt = this.store.current.attempts.find(({ id }) => id === finding?.attemptId);
    const ask = answered && finding && attempt ? decisionAfter(done, { finding, answered: this.answeredAs(attempt, finding) }) : undefined;
    const card = ask && !this.ctx.automation.stopped ? await this.askUser(job.botId, { ...ask, jobId: job.id }).catch((error: unknown) => { this.warn(`${job.id} question`)(error); return false; }) : false;
    await this.tell({
      botId: job.botId, jobId: job.id, key: `review:${job.id}`, title: `${job.id} · ${job.title}`, ...(asked.by === 'you' || card || done.status === 'stopped' ? { quiet: true } : {}),
      text: `${asked.by === 'you' ? 'The user had' : 'As the user allowed,'} Vocs Code ${asked.by === 'you' ? 'have' : 'had'} a fresh session look into one finding. It only read. The review of commit ${short(this.candidate(asked)?.head ?? '')}: ${this.outcome(scope)}. ${answered ? diagnosisLine(finding?.ref ?? 'It', answered) : `There is no answer that counts. ${done.detail ?? ''}`} ${card ? 'The user has a card with the question that is left, so don’t ask it again. You get the answer in a turn of its own.' : ask ? `Something is left for the user to decide: ${ask.question} Tell them what is known, the two choices (${ask.options.map(({ label }) => label).join(', or ')}) and that you recommend “${ask.options[ask.recommended]?.label ?? ''}”.` : 'It forces no change.'} Start no other review or repair for it unless the user asks.`
    });
  }

  /** What is known about findings that are not agreed on, for whoever has to decide. */
  private sides(scope: DeliveryScope): string {
    const said = this.standing(scope).flatMap(({ attempt }) => attempt ? this.findingsOf(attempt.id).flatMap((finding) => {
      const { proof, answer } = this.answeredAs(attempt, finding);
      const decided = decidedByTest(proof);
      const known = this.investigationsOf(scope.id).findLast(({ findingId, status }) => findingId === finding.id && status === 'answered')?.diagnosis;
      const word = !answer || answer.said === 'fixed' ? undefined : decided === 'real' ? `${finding.ref} is disputed, and the described test failed as described, so it is real.` : decided ? `${finding.ref} is not confirmed: the described test passed.` : known ? undefined : `${finding.ref} is disputed, and no test has decided it.`;
      return [...(word ? [word] : []), ...(known ? [diagnosisLine(finding.ref, known)] : [])];
    }) : []);
    return said.length ? ` ${said.slice(0, 3).join(' ')}` : '';
  }

  // ---- before a merge -------------------------------------------------------------------------

  /** What the target's tip means for this review. The task it is asked with is the one that counts now. */
  private weigh(attempt: ReviewAttempt, { target, ...now }: Now & { target: string }, job: BotJob): Promise<BaseResult> {
    const candidate = this.candidate(attempt);
    if (!candidate) return Promise.resolve({ files: [], redo: [attempt.axis], reason: 'its record is gone' });
    if (candidate.target.name !== target) return Promise.resolve({ files: [], redo: [attempt.axis], reason: `the commit was compared with ${candidate.target.name}` });
    const key = [candidate.id, now.head, now.base, now.brief].join(' ');
    const known = this.moves.get(key);
    if (known) return known;
    const asked = checkBase(job.projectRoot, candidate, now);
    this.moves.set(key, asked);
    // What Git could not tell this time it may tell the next.
    void asked.then(({ files, redo, conflict, newer }) => { if (redo.length > 1 && !files.length && !conflict && !newer) this.moves.delete(key); });
    return asked;
  }

  /** Which of the reviews that stand now also count for this commit on this tip, though they were made on another, and why. Starts nothing. */
  async standsOn(jobId: string, now: Omit<Now, 'brief'> & { target: string }): Promise<Map<string, string>> {
    const scope = this.scopeOf(jobId);
    const job = this.ctx.findJob(jobId);
    const found = new Map<string, string>();
    if (!scope || !job) return found;
    for (const { axis, attempt } of this.standing(scope)) {
      const candidate = attempt && this.candidate(attempt);
      if (!attempt || !candidate || !isConclusive(attempt)) continue;
      const { redo, reason } = await this.weigh(attempt, { ...now, brief: scope.briefs.at(-1)?.revision ?? 0 }, job);
      if (!redo.includes(axis)) found.set(attempt.id, `Reviewed as ${short(candidate.head)} on ${now.target} ${short(candidate.target.sha)}. Still valid for ${short(now.head)} on ${short(now.base)}: ${reason}`);
    }
    return found;
  }

  /** Asked in the very moment a merge goes out: a review can have begun since `beforeMerge`, or found something. */
  blocks(jobId: string): boolean {
    const scope = this.scopeOf(jobId);
    return this.isActive(jobId) || this.isPaused(jobId) || !!scope && this.standing(scope).some(({ attempt }) => attempt && attempt.status !== 'passed');
  }

  /**
   * Asked right before the app merges a job or asks the user about it. Looks where the target is now, has done again what
   * no longer counts, and has GitHub test the two together. That it finds nothing is no right to merge.
   * `may`: the app may merge this one by itself. Only then does it touch the pull request.
   */
  async beforeMerge(jobId: string, pr: { url: string; head: string; base: string }, may: () => boolean): Promise<MergeHold> {
    // Nobody knows then what was found.
    if (this.store.problem) return { ask: `The app can’t tell whether this was reviewed. ${this.store.problem}` };
    const scope = this.scopeOf(jobId);
    const job = this.ctx.findJob(jobId);
    if (!scope || !job) return {};
    const stops = this.stops.get(jobId) ?? 0;
    if (this.isActive(jobId)) return this.isPaused(jobId) ? { ask: 'Its review is paused and not over yet.' } : { wait: 'Its review is not over yet, so nothing was merged.' };
    const now = this.standing(scope);
    if (now.some(({ attempt }) => attempt?.status === 'changes')) return { ask: `Its review is not settled (${this.outcome(scope)}).${this.sides(scope)}` };
    const silent = now.find(({ attempt }) => attempt && attempt.status !== 'passed');
    if (silent?.attempt) return { ask: `The ${AXIS_WORDS[silent.axis]} review ${silent.attempt.why === 'base' ? `that was done again because ${pr.base} moved ` : ''}gave no answer (${STATUS_WORDS[silent.attempt.status].toLowerCase()}).${this.sides(scope)}` };
    if (this.isPaused(jobId)) return { ask: 'Its review is paused.' };
    const passed = now.flatMap(({ axis, attempt }) => (attempt?.status === 'passed' ? [{ axis, attempt }] : []));
    if (!passed.length) return {};
    await this.checkKept(passed.map(({ attempt }) => attempt));
    if (passed.some(({ attempt }) => this.lost.has(attempt.id))) return { ask: 'The report of its review is gone or was changed, so it can’t be verified any more.' };
    const tip = await freshTip(job.projectRoot, pr.base);
    if (!tip) return { ask: `The app could not read where ${pr.base} is now, so it can’t tell whether the review still counts.` };
    const brief = scope.briefs.at(-1)?.revision ?? 0;
    const looked = await Promise.all(passed.map(async ({ axis, attempt }) => ({ axis, attempt, move: await this.weigh(attempt, { head: pr.head, target: pr.base, base: tip, brief }, job), candidate: this.candidate(attempt) })));
    const known = (candidateId: string) => this.store.current.baseChecks?.some((entry) => entry.candidateId === candidateId && entry.head === pr.head && entry.to === tip && entry.brief === brief);
    const fresh = looked.filter(({ candidate, move }, at) => candidate && !move.newer && (candidate.target.sha !== tip || candidate.head !== pr.head) && !known(candidate.id) && looked.findIndex((entry) => entry.candidate?.id === candidate.id) === at);
    if (fresh.length) await this.update((draft) => {
      for (const { move, candidate } of fresh) if (candidate) (draft.baseChecks ??= []).push({ v: 1, id: newId('base'), scopeId: scope.id, candidateId: candidate.id, head: pr.head, from: candidate.target, to: tip, brief, ...move, at: this.ctx.now() });
    });
    // Counted from the user's last word on it.
    const since = this.store.current.candidates.findLast((entry) => entry.scopeId === scope.id && entry.by === 'you')?.at ?? 0;
    const tips = new Set((this.store.current.baseChecks ?? []).flatMap((entry) => (entry.scopeId === scope.id && entry.at >= since && entry.to !== entry.from.sha ? [entry.to] : [])));
    const restless = tips.size >= BASE_LIMITS.moves ? `${pr.base} moved ${tips.size} times while this was being brought up to date, so the app waits for you or a quieter moment.` : undefined;

    const redo = looked.filter(({ axis, move }) => !move.newer && move.redo.includes(axis));
    const first = redo[0];
    if (first) {
      const { reason, conflict } = first.move;
      const moved = `${pr.base} moved to ${short(tip)}, and the review no longer counts: ${reason}.`;
      if (conflict) return { wait: `${moved} Have the job take ${pr.base} in, settle the conflict, and push once. The review is done again after that.` };
      if (restless) return { ask: `${moved} ${restless}` };
      const redone = this.attemptsOf(scope.id).filter((attempt) => attempt.why === 'base' && this.candidate(attempt)?.by === 'app').length;
      if (redone + redo.length > BASE_LIMITS.redone) return { ask: `${moved} The app has already had ${redone} done again by itself. Press Review on the job’s card for another one.` };
      const free = this.limitOf(scope) - this.used(scope);
      if (redo.length > free) return { ask: `${moved} ${allUsed(this.limitOf(scope), free)}` };
      const off = this.ctx.automation.stopped ? ALL_STOPPED : this.forbids(scope);
      if (off) return { ask: `${moved} ${off} So it is not done again by itself.` };
      if (this.outOfTurns(job)) return { ask: `${moved} The job has used up its automatic turns, so it is not done again by itself.` };
      const axes = redo.map(({ axis }) => axis);
      const left = now.flatMap(({ axis, attempt, why }) => (axes.includes(axis) ? [] : [{ axis, why: why ?? `Not done again: ${looked.find((entry) => entry.axis === axis)?.move.reason ?? 'it was not asked for'}.`, ...(attempt ? { attemptId: attempt.id } : {}) }]));
      try {
        await this.enqueue(job, pr.head, { round: Math.max(...redo.map(({ attempt }) => attempt.round)), by: 'app', stops, axes, left, base: true });
      } catch (error) {
        if (error instanceof ReviewHeld) return { ask: `${moved} It could not be done again: ${error.message}` };
        throw error;
      }
      return { wait: `${moved} ${axes.map((axis) => AXIS_WORDS[axis]).join(' and ')} ${axes.length > 1 ? 'are' : 'is'} done again now, which uses no repair round. The app carries on after that.`, keeps: true };
    }
    return this.testedTogether(scope, job, pr, tip, may, restless);
  }

  /** The required checks have to have tested this commit together with this tip. */
  private async testedTogether(scope: DeliveryScope, job: BotJob, pr: { url: string; head: string; base: string }, tip: string, may: () => boolean, restless: string | undefined): Promise<MergeHold> {
    const checks = await this.ctx.deps.github.tested(pr.url, pr.head);
    if (!checks) return { ask: 'GitHub could not say which commits its required checks have tested.' };
    const old = checks.filter(({ base }) => base !== tip);
    if (!old.length) return {};
    const untested = `The required checks have not been seen to test this commit together with ${pr.base} ${short(tip)}.`;
    const { refreshed } = scope;
    if (refreshed?.head === pr.head && refreshed.base === tip) return this.ctx.now() - refreshed.at < RETEST_MS
      ? { wait: `${untested} GitHub was asked to test them again, and the app carries on when they pass.`, keeps: true } : { ask: `${untested} GitHub was asked to, and has not.` };
    if (restless) return { ask: `${untested} ${restless}` };
    if (!may()) return { ask: untested };
    for (const { workflow } of old) if (!await runsOnEdit(job.projectRoot, tip, workflow)) return { ask: `${untested} In this project the app can’t have that done without a push.` };
    await this.update((draft) => { for (const entry of draft.scopes) if (entry.id === scope.id) entry.refreshed = { head: pr.head, base: tip, at: this.ctx.now() }; });
    // Asked again right before it is sent: everything may have changed by then.
    const wanted = () => !this.closed && !this.blocks(job.id) && may();
    const { ok, output } = await this.ctx.deps.github.retest(pr.url, pr.head, { name: pr.base, sha: tip }, wanted);
    if (!ok) await this.update((draft) => { for (const entry of draft.scopes) if (entry.id === scope.id) delete entry.refreshed; });
    if (!ok && !wanted()) return { wait: 'Something changed meanwhile, so nothing was merged.' };
    return ok ? { wait: `${untested} GitHub tests them again now, and the app carries on when they pass.`, keeps: true } : { ask: `${untested} It could not be asked to: ${output ?? 'no reason was given'}` };
  }

  // ---- repair ---------------------------------------------------------------------------------

  /** Why nothing may be sent to the builder any more, whatever was allowed when the review began. */
  private outOfTurns(job: BotJob): boolean { return job.autoTurns >= MAX_AUTO_TURNS || job.checkFailures >= MAX_CHECK_FAILURES; }

  private revoked(job: BotJob): string | undefined {
    const bot = this.ctx.bot(job.botId);
    const builder = this.ctx.builderOf(job);
    if (!builder) return job.builderSessionId === UNKNOWN_BUILDER ? 'The app can’t tell which session built this, so nothing was sent.' : 'The session that built this is gone, so nothing was sent.';
    if (bot.archived) return 'Its bot is archived, so nothing was sent.';
    if (bot.held || bot.restored) return 'Its bot waits until you write to it, so nothing was sent.';
    if (bot.permissionMode === 'plan' || builder.config.permissionMode === 'plan') return 'The builder may only plan now, so nothing was sent.';
    if (!botProjects(bot, this.ctx.deps.settings().folders).some((root) => samePath(root, job.projectRoot))) return 'The bot no longer covers this project, so nothing was sent.';
    return undefined;
  }

  /** Says whether it was still open: a stop settles it too, and that stands. */
  private settlePacket(id: string, state: ReviewOperation['state'], detail?: string, also?: (draft: ReviewState) => void): Promise<boolean> {
    return this.update((draft) => {
      if (!draft.operations.some((operation) => operation.id === id && this.isPending(operation))) return false;
      also?.(draft);
      for (const operation of draft.operations) if (operation.id === id) {
        operation.state = state;
        if (detail) operation.detail = detail;
        if (state !== 'intent' && state !== 'sent') operation.settledAt = this.ctx.now();
      }
      return true;
    });
  }

  /** The next step of this job's repair, if it can be taken now. */
  private async goOn(jobId: string): Promise<void> {
    const scope = this.scopeOf(jobId);
    const job = this.ctx.findJob(jobId);
    if (!scope || !job || job.ended || this.ctx.automation.stopped || this.unsavedStops.has(jobId) || this.isBusy(scope.id)) return;
    const packet = this.packetOf(scope.id);
    // One lane sends and settles, so a packet found open here is past sending, even if that could not be saved.
    if (packet && this.isPending(packet)) { await this.answered(scope, job, packet); return; }
    const due = this.isPaused(jobId) ? undefined : this.repairDue(scope);
    if (due) { await this.sendFindings(scope, job, due); return; }
    const question = this.isPaused(jobId) || !this.jobs.isQuiet(job) ? undefined : this.questionDue(scope);
    if (question) await this.lookInto(scope, job, question);
  }

  private async sendFindings(scope: DeliveryScope, job: BotJob, due: readonly ReviewAttempt[]): Promise<void> {
    const last = this.attemptsOf(scope.id).at(-1);
    const candidate = last && this.candidate(last);
    // The user's words go first, and so does whatever else the job still has to do.
    if (!candidate || !this.jobs.isQuiet(job) || !this.jobs.hasRoom(job) || this.limits.blocksJob(job) || Date.now() < (this.occupied.get(job.id) ?? 0)) return;
    const halt = new AbortController();
    // From here on a stop finds it, also while it is being saved.
    this.sending.set(job.id, halt);
    try { await this.sendPacket(scope, job, due, candidate, halt.signal); } finally { this.sending.delete(job.id); }
  }

  private async sendPacket(scope: DeliveryScope, job: BotJob, due: readonly ReviewAttempt[], candidate: ReviewCandidate, signal: AbortSignal): Promise<void> {
    const { changed } = await checkoutState(job.worktree?.path ?? '');
    const attemptIds = due.map(({ id }) => id);
    const findings = this.toSend(attemptIds);
    const operation: ReviewOperation = { v: 1, id: newId('op'), scopeId: scope.id, attemptId: findings[0]?.attemptId ?? attemptIds[0] ?? '', attemptIds, action: 'send-repair', generation: scope.generation, head: candidate.head, state: 'intent', at: this.ctx.now() };
    const why = (changed ? undefined : UNSURE) ?? this.revoked(job) ?? (this.outOfTurns(job) ? 'The job has used up its automatic turns, so nothing was sent. Write to the bot to go on.' : undefined) ?? (this.jobs.isOpenToMessages(job) ? undefined : 'The job waits for you, so nothing was sent.') ?? (await this.lookAtHead(job) === candidate.head ? undefined : 'The job has newer commits than the reviewed one, so nothing was sent.') ?? await this.strays(job, scope);
    if (why) { await this.update((draft) => { draft.operations.push({ ...operation, state: 'held', detail: why, settledAt: operation.at }); }); return; }
    if (signal.aborted) return;
    const text = repairPacket({ id: operation.id, head: candidate.head, brief: scope.briefs.at(-1)?.text ?? job.brief, criteria: scope.briefs.at(-1)?.criteria ?? [], findings, uncommitted: changed ?? [] });
    await this.update((draft) => { draft.operations.push(operation); });
    let closing = false;
    // Asked right before it goes: everything may have changed while that was saved.
    const against = async (): Promise<string | undefined> => {
      const [now, allowed] = [this.ctx.findJob(job.id), this.scopeOf(job.id)];
      closing = this.closed;
      // Paused, also if the user let it go on right after, or the app closes: it goes later.
      if (signal.reason instanceof AtWork) throw new AtWork();
      if (this.ctx.automation.stopped) return TAKEN_BACK;
      if (this.closed || signal.aborted || !now || now.ended || !allowed?.repair || this.forbids(allowed, true) || allowed.generation !== operation.generation || !this.isPending(this.packetOf(scope.id))) return TAKEN_BACK;
      // Named in the packet, so it is written again if they changed.
      const current = (await checkoutState(now.worktree?.path ?? '')).changed;
      if (!current) return UNSURE;
      if (JSON.stringify(current) !== JSON.stringify(changed)) throw new AtWork();
      const strays = await this.strays(now, allowed);
      if (strays) return strays;
      return this.revoked(now) ?? (await this.lookAtHead(now) === candidate.head ? undefined : 'The job has newer commits than the reviewed one, so nothing was sent.');
    };
    try {
      await this.jobs.message(job.id, text, { mode: 'queue', byUser: false, now: { against, signal } });
      await this.settlePacket(operation.id, 'sent');
    } catch (error) {
      // Somebody was faster, or writes in its folder right now. Nothing went out, so it gets its turn after that.
      const occupied = error instanceof WorktreeLeaseConflictError;
      if (occupied) this.occupied.set(job.id, Date.now() + this.ctx.waits.pollMs);
      // The same if the app was closing: it was asked in time, so it surely did not go, and the next start can send it.
      if (occupied || closing || error instanceof AtWork) await this.update((draft) => { draft.operations = draft.operations.filter((entry) => entry.id !== operation.id || !this.isPending(entry)); });
      else await this.settlePacket(operation.id, 'held', errorMessage(error));
    }
  }

  /** The builder had its turn: what the app saw of it, and whether there is something to recheck. */
  private async answered(scope: DeliveryScope, job: BotJob, packet: ReviewOperation): Promise<void> {
    if (!this.jobs.isQuiet(job)) return;
    const stops = this.stops.get(job.id) ?? 0;
    const builder = this.ctx.builderOf(job);
    if (!builder) { await this.settlePacket(packet.id, 'held', 'The session that built this is gone.'); return; }
    const items = await this.ctx.deps.sessions.transcript(builder.id);
    const at = items.findIndex((item) => item.kind === 'user' && item.text.includes(packetMark(packet.id)));
    if (at < 0) { await this.settlePacket(packet.id, 'held', TAKEN_BACK); return; }
    const since = items.slice(at + 1);
    const turn = since.findLast((item) => item.kind === 'turn');
    if (this.before.has(packet.id) && (turn?.kind !== 'turn' || turn.status !== 'completed')) { await this.settlePacket(packet.id, 'held', REPAIR_CUT); return; }
    if (turn?.kind !== 'turn') return;
    if (turn.status !== 'completed') { await this.settlePacket(packet.id, 'held', 'The builder was stopped before it had answered. Once it has committed, start a review to have it checked.'); return; }
    const head = await this.lookAtHead(job);
    const state = await checkoutState(job.worktree?.path ?? '');
    const sent = this.toSend(packet.attemptIds ?? [packet.attemptId]);
    const { proofs, early } = seenRepair(since, sent, builder.cwd, builder.config.harness);
    if (head) for (const { ref, test } of sent) {
      const proof = proofs.get(ref);
      if (!test || proof?.state !== 'confirmed') continue;
      const now = await git(job.projectRoot, ['show', `${head}:${test.file}`]);
      if (now.code !== 0 || !keepsChecks(test.body, now.stdout)) {
        delete proof.passed;
        proof.detail = now.code === 0 ? 'It failed as described, but its check was changed afterwards.' : 'It failed as described, but the test is not in the commit.';
        proof.changedTest = { described: test.body, actual: redactSecrets(now.code === 0 ? now.stdout.slice(0, 6_000) : '') };
      }
    }
    const answers = answersOf(lastText(since), sent.map(({ ref }) => ref));
    const confirmed = [...proofs.values()].filter((proof) => proof.state === 'confirmed').length;
    const moved = !!head && head !== packet.head;
    const clean = !state.midOperation && state.changed?.length === 0;
    const onTop = moved && await isAncestor(job.projectRoot, packet.head, head);
    const notes = [
      `${confirmed} of ${sent.length} finding${sent.length === 1 ? '' : 's'} confirmed by a test the app saw fail.`,
      ...(moved && !confirmed && early.length ? [`Changed although nothing was confirmed: ${early.slice(0, 5).join(', ')}.`] : []),
      ...(!moved ? ['No new commit, so there is nothing to recheck.'] : !onTop ? ['The builder rewrote the reviewed commit, so it is not rechecked by itself.'] : !clean ? ['The builder left uncommitted files, so it is not rechecked by itself.'] : [])
    ];
    const current = this.scopeOf(job.id);
    const goes = moved && onTop && clean && !!current?.repair && current.generation === packet.generation;
    const { axes, left } = goes ? await this.toRecheck(scope, job, packet.head, head, sent) : { axes: [], left: [] };
    const free = this.limitOf(current) - this.used(scope);
    const why = !goes ? undefined : axes.length > free ? `${allUsed(this.limitOf(current), free)} The recheck needs ${axes.length}, so it did not start. Start it yourself to allow more.` : (await this.role(job, this.ctx.bot(job.botId))).held ?? (!this.outOfTurns(job) ? undefined : 'The job has used up its automatic turns, so it is not rechecked. Write to the bot, then start a review.');
    const open = await this.settlePacket(packet.id, 'done', [...notes, ...(why ? [why] : [])].join(' '), (draft) => {
      for (const finding of draft.findings) {
        const ref = sent.find(({ id }) => id === finding.id)?.ref;
        if (!ref) continue;
        const [proof, answer] = [proofs.get(ref), answers.get(ref)];
        if (proof) finding.proof = proof;
        if (answer) finding.answer = answer;
      }
    });
    const still = this.scopeOf(job.id);
    if (open && goes && !why && still?.repair && !this.forbids(still, true)) await this.enqueue(job, head, { round: REVIEW_LIMITS.rounds, by: 'app', stops, axes, left });
  }

  /**
   * Who looks again after a repair: each axis that did not pass, and one that passed if the repair touched anything its pass
   * rests on. That is every file the reviewed commit changed, whatever the reviewer named, and what else it read or cited.
   */
  private async toRecheck(scope: DeliveryScope, job: BotJob, from: string, to: string, sent: readonly SentFinding[]): Promise<{ axes: ReviewAxis[]; left: NonNullable<ReviewCandidate['notRun']> }> {
    const now = this.standing(scope);
    const base = this.store.current.candidates.find((entry) => entry.scopeId === scope.id && entry.head === from)?.mergeBase;
    // Undefined: Git can't tell, so everybody looks again.
    const [reviewed, touched] = base ? await Promise.all([changedFiles(job.projectRoot, base, from), changedFiles(job.projectRoot, from, to)]).catch((error: unknown) => { this.warn(`${job.id} files of the repair`)(error); return []; }) : [];
    const described = new Set(sent.flatMap(({ test }) => test?.file ?? []));
    const readBy = (which: (axis: ReviewAxis) => boolean) => new Set(now.flatMap(({ axis, attempt }) => (which(axis) ? [...attempt?.inspected ?? [], ...(attempt?.criteria ?? []).flatMap(({ evidence }) => evidence.map(fileOf))] : [])));
    const axes: ReviewAxis[] = [];
    const left: NonNullable<ReviewCandidate['notRun']> = [];
    for (const { axis, attempt, why } of now) {
      if (!attempt) { left.push({ axis, why: why ?? NO_CRITERIA }); continue; }
      const [mine, others] = [readBy((of) => of === axis), readBy((of) => of !== axis)];
      // The tests of the packet are known word for word.
      if (attempt.status === 'passed' && reviewed && touched && !touched.some((name) => reviewed.includes(name) || mine.has(name) || (!others.has(name) && !described.has(name)))) left.push({ axis, why: 'Not rechecked: the repair changed no file of the reviewed commit, and none that this review had read.', attemptId: attempt.id });
      else axes.push(axis);
    }
    return { axes, left };
  }

  // ---- stopping -------------------------------------------------------------------------------

  /** Counts at once for everything that has not gone out. */
  async stop(jobId: string, detail = 'You stopped it.'): Promise<string> {
    this.stops.set(jobId, (this.stops.get(jobId) ?? 0) + 1);
    this.sending.get(jobId)?.abort();
    if (this.run?.jobId === jobId) cutRun(this.run, { status: 'stopped', detail });
    // Kept as over, so the same commit is not taken for a new one.
    const handed = this.handed.get(jobId);
    const waited = this.waitsForStart(jobId);
    if (handed && waited) this.handed.set(jobId, { ...handed, over: true, note: detail });
    this.unsavedStops.set(jobId, detail);
    this.unsavedPauses.delete(jobId);
    return await this.saveStop(jobId, detail) || waited ? 'Review stopped' : 'There is no review to stop';
  }

  /**
   * In one step, and in line from the moment it is asked for: what was being saved before it counts as well, and the app
   * waits for that line when it closes. The one that runs is stopped here too, since nobody may be left to settle it.
   */
  private async saveStop(jobId: string, detail: string, /** Only what runs or waits to. Else all stays as it is, a pause too. */ onlyLive = false): Promise<boolean> {
    const away: Pick<Run, 'attemptId' | 'sessionId'>[] = [];
    const looking = this.scopeOf(jobId);
    const due = !!looking && !!this.questionDue(looking);
    const running = this.run?.jobId === jobId ? this.run.attemptId : undefined;
    const stopped = await this.update((draft) => {
      const at = this.ctx.now();
      const scope = draft.scopes.find((entry) => entry.jobId === jobId);
      const live = sessionsOf(draft, scope?.id).filter(isLive);
      if (onlyLive && !live.length) return UNCHANGED;
      const kept = this.putHanded(draft);
      const pending = draft.operations.filter((operation) => operation.scopeId === scope?.id && this.isPending(operation));
      const was = !!scope && (live.length > 0 || pending.some(({ action }) => action === 'send-repair') || due || !!this.repairDue(scope));
      if (!scope || !was && !(scope.auto && scope.repair) && !scope.investigates && !scope.paused) return kept ? false : UNCHANGED;
      Object.assign(scope, { generation: scope.generation + 1, repair: false, updatedAt: at });
      delete scope.paused;
      delete scope.investigates;
      for (const attempt of live) {
        if (attempt.limited && attempt.id !== running) away.push({ attemptId: attempt.id, ...(attempt.sessionId ? { sessionId: attempt.sessionId } : {}) });
        Object.assign(attempt, { status: 'stopped', detail, endedAt: at });
        delete attempt.limited;
      }
      for (const operation of pending) Object.assign(operation, { state: 'held', detail, settledAt: at });
      return was;
    });
    if (this.unsavedStops.get(jobId) === detail) this.unsavedStops.delete(jobId);
    await this.clearAway(jobId, away);
    return stopped === true;
  }

  /** What a review that waited for a limit had kept. */
  private async clearAway(jobId: string, attempts: readonly Pick<Run, 'attemptId' | 'sessionId'>[]): Promise<void> {
    for (const entry of attempts) await this.runner.putAway({ jobId, sign: 0, halt: new AbortController(), ...entry } as Run, entry.attemptId);
  }

  /** Everything the app does by itself has been stopped, so nothing of any review goes on. */
  async stopAll(): Promise<void> {
    if (this.store.problem) return;
    const ids = this.known().filter((jobId) => this.isActive(jobId) || this.scopeOf(jobId)?.investigates || this.scopeOf(jobId)?.auto && this.scopeOf(jobId)?.repair);
    // A review the user asked for just before this is still being looked at or saved, and nothing of it is known yet.
    const rest = this.ctx.state.jobs.flatMap(({ id }) => ids.includes(id) ? [] : id);
    const ended = await Promise.allSettled([...ids.map((jobId) => this.stop(jobId, ALL_STOPPED)), ...rest.map(async (jobId) => {
      this.stops.set(jobId, (this.stops.get(jobId) ?? 0) + 1);
      try { await this.saveStop(jobId, ALL_STOPPED, true); } catch (error) { this.unsavedStops.set(jobId, ALL_STOPPED); throw error; }
    })]);
    for (const one of ended) if (one.status === 'rejected') throw one.reason;
  }

  // ---- pausing --------------------------------------------------------------------------------

  /** Nothing further starts or is sent until the user goes on. A reviewer at work ends its turn, and what it found is kept. */
  async pause(jobId: string): Promise<string> {
    if (!this.scopeOf(jobId) || !this.isActive(jobId)) throw new Error('There is no review to pause.');
    this.unsavedPauses.add(jobId);
    // Findings that have not gone out by now wait as well.
    this.sending.get(jobId)?.abort(new AtWork());
    this.ctx.deps.changed();
    await this.savePause(jobId, true);
    return this.holds(jobId) ? 'Paused. The reviewer at work finishes, and nothing more starts after it.' : 'Review paused';
  }

  /** The user lets it go on, and has a usage limit it waits for tried right now. */
  async goOnByUser(jobId: string): Promise<string> {
    if (this.ctx.automation.stopped) throw new Error('You stopped all automation. Allow it again first.');
    const scope = this.scopeOf(jobId);
    const limited = scope && sessionsOf(this.store.current, scope.id).find((attempt) => attempt.limited && attempt.status === 'queued');
    const meta = limited?.sessionId ? this.ctx.deps.sessions.get(limited.sessionId) : undefined;
    const paused = this.isPaused(jobId);
    if (!paused && !meta) throw new Error('This review is not waiting for you.');
    if (paused) {
      // A yes counts once it is saved.
      await this.savePause(jobId, false);
    } else if (meta) await this.limits.trySession(meta);
    this.ctx.deps.changed();
    this.soon();
    return paused ? 'The review goes on' : 'Trying again now';
  }

  private async savePause(jobId: string, on: boolean): Promise<void> {
    await this.update((draft) => {
      const scope = draft.scopes.find((entry) => entry.jobId === jobId);
      if (!scope || !on && !scope.paused || on && scope.paused) return UNCHANGED;
      if (on) scope.paused = { at: this.ctx.now() }; else delete scope.paused;
      return undefined;
    });
    this.unsavedPauses.delete(jobId);
  }

  /** Whether findings may go to the builder. Turned on after a review, it sends what that found. */
  async allowRepair(jobId: string, on: boolean): Promise<string> {
    const scope = this.scopeOf(jobId);
    if (!scope) throw new Error('This job has no review.');
    if (on && this.ctx.automation.stopped) throw new Error('You stopped all automation. Allow it again first.');
    const packet = this.packetOf(scope.id);
    if (on && packet && packet.state !== 'held') throw new Error('The findings went to the builder already.');
    if (on && packet && !(packet.attemptIds ?? [packet.attemptId]).includes(this.attemptsOf(scope.id).at(-1)?.id ?? '')) throw new Error('There is a newer review by now.');
    // One the builder has seen is not sent a second time.
    const builder = on && packet ? this.ctx.deps.sessions.get(scope.builderSessionId) : undefined;
    if (on && packet && builder && hasPacket(await this.ctx.deps.sessions.transcript(builder.id), packet)) throw new Error('The builder has these findings already. Once it has committed, start a review to have it checked.');
    // Asked for once all are over, it goes with what there is.
    const partial = on && !this.attemptsOf(scope.id).some(isLiveReview);
    await this.update((draft) => {
      for (const entry of draft.scopes) if (entry.id === scope.id) {
        Object.assign(entry, { repair: on, partial, generation: entry.generation + 1, updatedAt: this.ctx.now() });
        // The user's own word from here on.
        if (on) delete entry.auto;
      }
      if (on && packet) draft.operations = draft.operations.filter(({ id }) => id !== packet.id);
      if (!on) for (const operation of draft.operations) if (operation.id === packet?.id && operation.state === 'intent') Object.assign(operation, { state: 'held', detail: 'You turned repair off before it was sent.', settledAt: this.ctx.now() });
    });
    this.soon();
    return on ? 'Findings go to the builder once' : 'Nothing goes to the builder by itself';
  }

  /** Someone stopped the reviewer's own session. */
  halted(sessionId: string): void {
    const { run } = this;
    const waiting = [...this.store.current.attempts, ...this.store.current.investigations ?? []].find((attempt) => attempt.limited && attempt.sessionId === sessionId && isLive(attempt));
    const job = waiting && run?.sessionId !== sessionId ? this.jobOfAttempt(waiting) : undefined;
    if (job) { void this.stopByUser(job.id).catch(this.warn(`${job.id} stop`)); return; }
    if (run?.sessionId !== sessionId || run.over) return;
    cutRun(run, { status: 'stopped', detail: 'You stopped it.' });
    if (this.scopeOf(run.jobId)?.auto) void this.stopByUser(run.jobId).catch(this.warn(`${run.jobId} stop`));
  }

  /** A bot that is deleted takes its jobs along, and with them their reviews. */
  async forgetBot(botId: string): Promise<void> {
    if (this.store.problem) return;
    await this.store.flush();
    const gone = this.store.current.scopes.filter((scope) => scope.botId === botId);
    if (this.run && gone.some(({ jobId }) => jobId === this.run?.jobId)) cutRun(this.run, { status: 'stopped', detail: 'Its bot was deleted.' });
    const waiting = [...this.store.current.attempts, ...this.store.current.investigations ?? []].filter((attempt) => attempt.limited && isLive(attempt) && attempt.id !== this.run?.attemptId && gone.some(({ id }) => id === attempt.scopeId));
    await this.store.forget(gone.map(({ id }) => id));
    await this.clearAway('', waiting.map(({ id, sessionId }) => ({ attemptId: id, ...(sessionId ? { sessionId } : {}) })));
    await this.forgetHanded();
    await this.auto.forget(({ scope, key }) => scope === 'bot' && key === botId || scope === 'job' && !this.ctx.findJob(key));
  }
}
