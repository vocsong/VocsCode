/**
 * What has to hold in every order. Judged by what the user did, what reached a model and what is on record, not by what
 * the review code thinks it is doing.
 */
import { fileIn, headOf } from './outside';
import { jobId, switchedOff, type App, type Asked, type Lasting } from './app';
import type { Happening } from './play';
import { isAnswered, isLiveReview, type ReviewAttempt, type ReviewState } from '../../../src/shared/review';

export class Broken extends Error {}
/** A no of the user for one job. `saved`: it was on file before the app went, so it outlives that. `spares`: the reviewer that was at work already. */
interface No { saved: boolean; spares?: string | undefined }

export class Rules {
  private broken?: string;
  private allStopped = false;
  /** How often everything was stopped, so a yes from before a later stop changes nothing. */
  private stops = 0;
  private readonly stopped = new Map<number, No>();
  private readonly paused = new Map<number, No>();
  /** How often the user asked for a review of each job. */
  private readonly clicks = new Map<number, number>();
  /** Jobs the user had reviewed themselves after they stopped everything. */
  private readonly theirs = new Set<number>();
  /** What was asked, with how often the user had clicked by then. */
  private readonly reviews: (Asked & { clicks: number })[] = [];
  private readonly packets = new Set<number>();
  /** Jobs whose findings may have been let go of: the user said no at some point, or the app was gone in the middle of it. */
  private readonly excused = new Set<number>();
  private looked?: Readonly<ReviewState>;
  private readonly ended = new Map<string, ReviewAttempt['status']>();

  constructor(private readonly world: Lasting, private readonly app: () => App) {}

  fail(what: string): void { this.broken ??= what; }
  get answered(): number { return [...this.ended.values()].filter((status) => isAnswered({ status })).length; }
  private get state(): Readonly<ReviewState> { return this.app().reviews.store.current; }

  /** The user, or the builder's tool, did this. `doing`: until the app has taken it in. */
  did(what: Happening['what'], job: number, doing: Promise<unknown>): void {
    const no = (list: Map<number, No>, spares?: string) => {
      const one: No = { saved: false, spares };
      list.set(job, one);
      doing.then(() => { one.saved = true; }, () => { if (list === this.paused && list.get(job) === one) list.delete(job); });
    };
    if (what === 'review') {
      this.clicks.set(job, (this.clicks.get(job) ?? 0) + 1);
      const [stopped, paused] = [this.stopped.get(job), this.paused.get(job)];
      this.stopped.delete(job);
      this.paused.delete(job);
      this.theirs.add(job);
      // Refused, it changes nothing about what the user had said before.
      doing.catch(() => {
        if (stopped && !this.stopped.has(job)) this.stopped.set(job, stopped);
        if (paused && !this.paused.has(job)) this.paused.set(job, paused);
      });
    } else if (what === 'stop review') { no(this.stopped); this.excused.add(job); }
    else if (what === 'pause') no(this.paused, this.app().reviews.holds(jobId(job)) ? this.app().reviews['run']?.attemptId : undefined);
    else if (what === 'go on') this.paused.delete(job);
    else if (what === 'stop all') { this.allStopped = true; this.stops++; this.theirs.clear(); this.excuseAll(); }
    else if (what === 'allow') { const { stops } = this; doing.then(() => { if (stops === this.stops) this.allStopped = false; }, () => undefined); }
    doing.catch(() => undefined);
  }

  private excuseAll(): void { for (const job of this.world.branches.keys()) this.excused.add(job); }

  /** The app is gone. What the user had asked for and was not saved by then went with it. */
  gone(how: 'crash' | 'close'): void {
    if (how === 'close' && this.allStopped && !switchedOff(this.world)) this.fail('Stop all automation was not saved as the app closed');
    this.allStopped = switchedOff(this.world);
    if (how === 'crash') this.excuseAll();
    for (const list of [this.stopped, this.paused]) for (const [job, { saved }] of list) if (!saved) list.delete(job);
  }

  /** Something has just reached a model. */
  asked(one: Asked): void {
    const { as, job, attempt, commit } = one;
    const what = as === 'packet' ? `Findings went to the builder of job ${job}` : `A review of ${commit.slice(0, 4)} began`;
    if (this.allStopped && (as === 'packet' || !this.theirs.has(job))) this.fail(`${what} after Stop all automation`);
    if (this.stopped.has(job)) this.fail(`${what} after its review was stopped`);
    const paused = this.paused.get(job);
    if (paused && (as === 'packet' || paused.spares !== attempt)) this.fail(`${what} after its review was paused`);
    if (as === 'packet') {
      if (this.packets.has(job)) this.fail(`${what} a second time`);
      this.packets.add(job);
      return;
    }
    if ([...this.world.sessions.values()].some(({ meta }) => meta.bot?.role === 'review' && meta.id !== one.session && meta.status === 'running')) this.fail('Two reviewers were at work at once');
    const replaces = this.state.attempts.find(({ id }) => id === attempt)?.replaces;
    const clicks = this.clicks.get(job) ?? 0;
    for (const before of this.reviews) if (before.commit === commit) {
      const status = this.state.attempts.find(({ id }) => id === before.attempt)?.status;
      if (before.attempt === attempt) this.fail(`One review of ${commit.slice(0, 4)} was asked twice`);
      if (status && (isAnswered({ status }) || isLiveReview({ status }))) this.fail(`${what} though one is ${status}`);
      if (before.clicks === clicks && !replaces) this.fail(`${what} a second time, which nobody asked for`);
      if (before.clicks === clicks && this.world.reported.some((done) => done.attempt === before.attempt)) this.fail(`${what} though its report was there`);
    }
    this.reviews.push({ ...one, clicks });
  }

  /** After every step. */
  check(): void {
    const { state } = this;
    if (state !== this.looked) {
      this.looked = state;
      for (const attempt of state.attempts) this.recorded(state, attempt);
      const replaced = state.attempts.flatMap(({ replaces }) => replaces ?? []);
      if (new Set(replaced).size !== replaced.length) this.fail('One review was replaced twice');
    }
    if (this.broken) throw new Broken(this.broken);
  }

  private recorded(state: Readonly<ReviewState>, { id, status, candidateId }: ReviewAttempt): void {
    const before = this.ended.get(id);
    if (isLiveReview({ status }) && !before || before === status) return;
    if (before && (isAnswered({ status: before }) || isAnswered({ status }) || isLiveReview({ status }))) this.fail(`A review that was ${before} became ${status}`);
    this.ended.set(id, status);
    if (!isAnswered({ status })) return;
    const head = state.candidates.find((entry) => entry.id === candidateId)?.head;
    const report = this.world.reported.find(({ attempt }) => attempt === id);
    if (!report || report.commit !== head) this.fail(`A result was recorded for ${head?.slice(0, 4)}, which its reviewer never read`);
    else if (report.head !== head) this.fail(`A result for ${head.slice(0, 4)} counts, though the job was at ${report.head.slice(0, 4)} before the report came`);
    if (state.findings.some((finding) => finding.attemptId === id && finding.location !== `${fileIn(head ?? '')}:1`)) this.fail('A finding was recorded for another commit');
  }

  /** Nothing more comes by itself. */
  atRest(): void {
    this.check();
    // A pause can be on file although the app was gone before it could say so.
    if (this.allStopped || this.paused.size || this.state.scopes.some(({ paused }) => paused)) return;
    const open = this.state.attempts.find(isLiveReview);
    const packet = this.state.operations.find(({ action, state }) => action === 'send-repair' && (state === 'intent' || state === 'sent'));
    if (open) this.fail(`A review stayed ${open.status} for good`);
    else if (packet) this.fail(`The findings stayed ${packet.state} for good`);
    for (const scope of this.state.scopes) {
      const job = this.world.branches.findIndex((_, at) => jobId(at) === scope.jobId);
      const last = this.state.attempts.findLast(({ scopeId }) => scopeId === scope.id);
      const head = this.state.candidates.find(({ id }) => id === last?.candidateId)?.head;
      if (last?.status === 'changes' && last.round === 1 && scope.repair && head === headOf(job) && !this.packets.has(job) && !this.excused.has(job)) this.fail(`The findings never went to the builder of job ${job}`);
    }
    this.check();
  }
}
