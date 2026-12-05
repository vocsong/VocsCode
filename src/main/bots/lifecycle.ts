import { clearTimeout, setTimeout } from 'node:timers';
import type { BotBoundJob, BotJob, BotJobState, BotStopReason } from '../../shared/bots';
import type { Logger } from '../log';
import { appendBotAudit, BotFault, type BotState, type BotStore } from './store';

const transitions: Record<BotJobState, readonly BotJobState[]> = {
  queued: ['starting', 'cancelled', 'interrupted'], starting: ['running', 'blocked', 'failed', 'cancelled', 'interrupted'],
  running: ['awaiting_owner', 'completed', 'failed', 'blocked', 'cancelled', 'interrupted'],
  awaiting_owner: ['running', 'completed', 'failed', 'blocked', 'cancelled', 'interrupted'],
  completed: [], blocked: [], failed: [], cancelled: [], interrupted: []
};
const bound = (job: BotJob): job is BotBoundJob => job.binding !== null;
type PendingJob = BotBoundJob & { state: 'queued' | 'starting' | 'running' | 'awaiting_owner' };
const pending = (job: BotJob): job is PendingJob => bound(job) && transitions[job.state].length > 0;
const holding = (job: BotJob) => job.checkRequired || (pending(job) && job.state !== 'queued');
const audit = (state: BotState, job: BotBoundJob, kind: Parameters<typeof appendBotAudit>[1]['kind'], reason: Parameters<typeof appendBotAudit>[1]['reason']) =>
  appendBotAudit(state, { botId: job.botId, jobId: job.id, at: Date.now(), kind, reason });

function transition(state: BotState, job: BotBoundJob, next: BotJobState, checkRequired = false) {
  if (!transitions[job.state].includes(next)) throw new BotFault('store_unavailable');
  job.state = next;
  job.checkRequired = checkRequired;
  job.updatedAt = Date.now();
  audit(state, job, 'job_transition', next);
}

type Admission = 'ready' | 'session_unavailable';
interface Work {
  controller: AbortController;
  finish: (status: BotJobState) => void;
  done: Promise<BotJobState>;
  settleAdmission: (result: Admission) => void;
  launch: (job: BotBoundJob, controller: AbortController) => Promise<(() => Promise<void>) | undefined>;
}
// One desktop owns userData. Multiple registries sharing its store must not recover each other's live work.
const live = new Map<string, Work>();
const STOP_GRACE_MS = 500;

export class BotLifecycle {
  private recovery?: Promise<null>;
  constructor(private readonly store: BotStore, private readonly log?: Logger) {}

  ready() {
    return this.recovery ??= this.store.reconcile((state) => state.jobs.some((job) => pending(job) && !live.has(job.id)), (state) => {
      for (const job of state.jobs.filter(pending)) if (!live.has(job.id)) {
        transition(state, job, 'interrupted', true);
        audit(state, job, 'job_reconciled', 'restart');
      }
      return null;
    })
      .catch((error: unknown) => { this.recovery = undefined; throw error; });
  }

  reserve(state: BotState, job: BotBoundJob, launch: Work['launch']) {
    if (state.jobs.some((other) => other.binding?.hostId === job.binding.hostId && other.checkRequired)) throw new BotFault('check_required');
    let finish!: Work['finish'];
    const done = new Promise<BotJobState>((resolve) => { finish = resolve; });
    let settleAdmission!: Work['settleAdmission'];
    const admission = new Promise<Admission>((resolve) => { settleAdmission = resolve; });
    live.set(job.id, { controller: new AbortController(), finish, done, launch, settleAdmission });
    audit(state, job, 'job_transition', 'queued');
    return admission;
  }

  forgetReservation(id: string | undefined) { if (id) live.delete(id); }

  async dispatch() {
    const job = await this.store.transactOnce<BotBoundJob | null>((state) =>
      this.next(state) ? undefined : null, (state) => {
      const job = this.next(state);
      if (!job) return null;
      transition(state, job, 'starting');
      return job;
    });
    const work = job && live.get(job.id);
    if (job && work) void this.execute(job, work).catch(() => {
      work.settleAdmission('session_unavailable');
      // On persistence failure keep the durable lease.
      this.log?.('warn', 'Could not persist Vocs Bots job lifecycle.');
    });
  }

  private next(state: Readonly<BotState>) {
    if (!state.previewEnabled) return undefined;
    return state.jobs.find((job): job is BotBoundJob => bound(job) && job.state === 'queued' && live.has(job.id) &&
      !state.jobs.some((other) => other.binding?.hostId === job.binding.hostId && holding(other)));
  }

  private async execute(job: BotBoundJob, work: Work) {
    let outcome: BotJobState = 'completed';
    let admission: Admission = 'ready';
    let admitted = false;
    try {
      if (!work.controller.signal.aborted) {
        const run = await work.launch(job, work.controller).catch((error: unknown) => {
          if (error instanceof BotFault && error.code === 'session_unavailable') admission = error.code;
          throw error;
        });
        if (run && !work.controller.signal.aborted && await this.running(job)) {
          admitted = true;
          work.settleAdmission('ready');
          await run();
        }
      }
    } catch (error) {
      outcome = !admitted && error instanceof BotFault && error.code === 'skill_unavailable' ? 'blocked' : 'failed';
    }
    try {
      const final = await this.store.transact((state) => {
        const saved = this.job(state, job.sessionId);
        if (!pending(saved)) return saved.state;
        const stopped = !!saved.stopReason;
        transition(state, saved, stopped ? 'cancelled' : outcome);
        if (stopped) audit(state, saved, 'stop_outcome', 'stop_confirmed');
        return saved.state;
      });
      work.settleAdmission(final === 'failed' ? admission : 'ready');
      work.finish(final);
    } finally { live.delete(job.id); }
    await this.dispatch();
  }

  private async running(job: BotBoundJob): Promise<boolean> {
    return this.store.transact((state) => {
      const saved = this.job(state, job.sessionId);
      if (saved.state !== 'starting' || saved.stopReason) return false;
      transition(state, saved, 'running');
      return true;
    });
  }

  async awaiting(job: BotBoundJob, waiting: boolean): Promise<void> {
    await this.store.transactOnce((state) => {
      const saved = this.job(state, job.sessionId);
      return saved.stopReason || saved.state !== (waiting ? 'running' : 'awaiting_owner') ? null : undefined;
    }, (state) => { transition(state, this.job(state, job.sessionId), waiting ? 'awaiting_owner' : 'running'); return null; });
  }

  job(state: Readonly<BotState>, sessionId: string): BotBoundJob {
    const job = state.jobs.find((job) => job.ownerId === state.owner.id && job.sessionId === sessionId);
    if (!job || !bound(job)) throw new BotFault('not_found');
    return job;
  }

  markStops(state: BotState, matches: (job: BotBoundJob) => boolean, reason: BotStopReason) {
    const affected = state.jobs.filter(pending).filter(matches);
    for (const job of affected) {
      job.stopReason ??= reason;
      if (job.state === 'queued') {
        transition(state, job, 'cancelled');
        audit(state, job, 'stop_outcome', 'stop_confirmed');
      }
    }
    return affected;
  }

  async observeStop(job: BotBoundJob): Promise<'cancelled' | 'interrupted' | 'not_running'> {
    const work = live.get(job.id);
    if (job.state === 'cancelled') {
      work?.settleAdmission('ready');
      live.delete(job.id);
      await this.dispatch();
      return 'cancelled';
    }
    if (!pending(job)) return job.checkRequired ? 'interrupted' : 'not_running';
    work?.controller.abort();
    if (work) {
      let cancelTimer: (() => void) | undefined;
      const timeout = new Promise<undefined>((resolve) => {
        const timer = setTimeout(resolve, STOP_GRACE_MS);
        cancelTimer = () => clearTimeout(timer);
      });
      const final = await Promise.race([work.done, timeout]);
      cancelTimer?.();
      if (final === 'cancelled' || final === 'interrupted') return final;
    }
    const status = await this.store.transact((state) => {
      const saved = this.job(state, job.sessionId);
      if (pending(saved)) {
        transition(state, saved, 'interrupted', true);
        audit(state, saved, 'stop_outcome', 'stop_unconfirmed');
      }
      return saved.checkRequired ? 'interrupted' : saved.state === 'cancelled' ? 'cancelled' : 'not_running';
    });
    work?.settleAdmission('ready');
    return status;
  }

  async clear(sessionId: string) {
    const job = await this.store.transact((state) => {
      if (!state.previewEnabled) throw new BotFault('preview_off');
      const job = this.job(state, sessionId);
      if (job.checkRequired) {
        if (live.has(job.id)) throw new BotFault('check_required');
        job.checkRequired = false;
        job.updatedAt = Date.now();
        audit(state, job, 'check_cleared', null);
      }
      return job;
    });
    await this.dispatch();
    return job;
  }
}
