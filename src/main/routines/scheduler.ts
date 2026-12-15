import {
  afterFire, isRoutineTimestamp, MAX_ROUTINES_PER_SESSION, nextFrom, routineSummary, timerDelay, validateRoutineInput,
  type Routine, type RoutineOutcome, type RoutineSummary
} from '../../shared/routines';
import type { Logger } from '../log';
import { errorMessage } from '../util/async';
import { newRoutineId, RoutineStore } from './store';

export type RoutineSessionState = 'idle' | 'busy' | 'stopped' | 'blocked' | 'unsupported' | 'missing';
export interface RoutineDelivery {
  signal: AbortSignal;
  /** Call synchronously just before handing input to the adapter. */
  handOff(): void;
}
export interface RoutineHost {
  state(sessionId: string): RoutineSessionState;
  deliver(sessionId: string, routine: Routine, mode: 'now' | 'queue', delivery: RoutineDelivery): Promise<void>;
}
export interface RoutineClock {
  now(): number;
  arm(delay: number, wake: () => Promise<void>): () => void;
}

const systemClock: RoutineClock = {
  now: Date.now,
  arm: (delay, wake) => {
    const timer = setTimeout(() => { void wake(); }, delay);
    timer.unref();
    return () => clearTimeout(timer);
  }
};

const retryDelay = 1000;
function nextRun(routine: Pick<Routine, 'kind' | 'spec'>, now: number, strictlyFuture = false): number {
  const next = nextFrom(routine.kind, routine.spec, now, strictlyFuture);
  if (!isRoutineTimestamp(next)) throw new Error('Routine next fire is out of range.');
  return next;
}

export class RoutineScheduler {
  private running = false;
  private readonly shutdown = new AbortController();
  private get closed(): boolean { return this.shutdown.signal.aborted; }
  private startup?: Promise<void>;
  private ticking?: Promise<void>;
  private cancelTimer?: () => void;
  private readonly listeners = new Set<(summaries: RoutineSummary[]) => void>();
  // An adapter may acknowledge after its idle event or the receipt may need a write retry.
  private readonly deliveries = new Map<string, { sessionId: string; handedOff: boolean; idle: boolean }>();
  // Never resend because the write of an already-attempted fire failed.
  private readonly uncommitted = new Map<string, (draft: Routine[]) => boolean>();

  constructor(private readonly store: RoutineStore, private readonly host: RoutineHost, private readonly log: Logger, private readonly clock = systemClock) {}

  start(): Promise<void> {
    this.startup ??= this.initialize().catch((error) => {
      this.startup = undefined;
      throw error;
    });
    return this.startup;
  }

  private async initialize(): Promise<void> {
    const dropped: string[] = [];
    const changed = await this.store.rebaseOnStartup((draft) => {
      let dirty = false;
      const now = this.clock.now();
      for (const [index, routine] of [...draft.entries()].reverse()) {
        const expired = routine.kind === 'in' && routine.nextRunAt < now;
        if (expired || this.host.state(routine.sessionId) === 'missing') {
          if (expired) dropped.push(routine.id);
          draft.splice(index, 1);
          dirty = true;
        } else {
          if (!routine.paused && routine.nextRunAt < now) {
            routine.nextRunAt = nextRun(routine, now, true);
            dirty = true;
          }
          if (routine.pending) { routine.pending = false; dirty = true; }
        }
      }
      return dirty;
    });
    for (const id of dropped) this.log('info', `routines: ${id} dropped-expired`);
    if (this.closed) return;
    this.running = true;
    if (changed) this.publish();
    this.arm();
  }

  /** Fence new fires synchronously, then wait for any already-admitted fire. */
  async stop(): Promise<void> {
    this.shutdown.abort();
    this.running = false;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    await this.startup?.catch((error) => this.log('warn', `routines: startup did not finish: ${errorMessage(error)}`));
    await this.ticking;
    for (const id of this.uncommitted.keys()) await this.commitFire(id);
  }

  subscribe(listener: (summaries: RoutineSummary[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async listAll(): Promise<RoutineSummary[]> {
    return (await this.store.list()).map(routineSummary);
  }

  async list(sessionId: string): Promise<RoutineSummary[]> {
    return (await this.listAll()).filter((routine) => routine.sessionId === sessionId);
  }

  async add(sessionId: string, input: unknown): Promise<RoutineSummary> {
    const valid = validateRoutineInput(input);
    return this.edit((draft) => {
      if (this.host.state(sessionId) === 'missing') throw new Error('Session not found.');
      if (draft.filter((routine) => routine.sessionId === sessionId).length >= MAX_ROUTINES_PER_SESSION) throw new Error('A session can have at most 20 routines.');
      const now = this.clock.now();
      const routine: Routine = { ...valid, id: newRoutineId(draft), sessionId, createdAt: now, nextRunAt: nextRun(valid, now), runs: 0, paused: false, pending: false };
      draft.push(routine);
      return routineSummary(routine);
    });
  }

  pause(sessionId: string, id: string): Promise<RoutineSummary> {
    return this.edit((draft) => {
      const routine = this.scoped(draft, sessionId, id);
      routine.paused = true;
      return routineSummary(routine);
    });
  }

  resume(sessionId: string, id: string): Promise<RoutineSummary> {
    return this.edit((draft) => {
      const routine = this.scoped(draft, sessionId, id);
      routine.paused = false;
      routine.nextRunAt = nextRun(routine, this.clock.now());
      return routineSummary(routine);
    });
  }

  remove(sessionId: string, id: string): Promise<void> {
    return this.edit((draft) => { draft.splice(draft.indexOf(this.scoped(draft, sessionId, id)), 1); });
  }

  async pauseForRetirement(sessionId: string): Promise<void> {
    await this.edit((draft) => {
      for (const routine of draft) {
        if (routine.sessionId !== sessionId) continue;
        routine.paused = true;
        routine.pending = false;
      }
    });
  }

  async removeForSession(sessionId: string): Promise<void> {
    await this.update((draft) => {
      const kept = draft.filter((routine) => routine.sessionId !== sessionId);
      if (kept.length === draft.length) return false;
      draft.splice(0, draft.length, ...kept);
      return true;
    });
  }

  async onSessionIdle(sessionId: string): Promise<void> {
    let inFlight = false;
    for (const delivery of this.deliveries.values()) {
      if (delivery.sessionId === sessionId && delivery.handedOff) { delivery.idle = true; inFlight = true; }
    }
    if (!inFlight && !this.store.snapshot().some((routine) => routine.sessionId === sessionId && routine.pending)) return;
    await this.update((draft) => {
      let changed = false;
      for (const routine of draft) {
        if (routine.sessionId === sessionId && routine.pending) { routine.pending = false; changed = true; }
      }
      return changed;
    });
  }

  private scoped(draft: Routine[], sessionId: string, id: string): Routine {
    const routine = draft.find((candidate) => candidate.id === id && candidate.sessionId === sessionId);
    if (!routine) throw new Error('Routine not found.');
    return routine;
  }

  private async edit<T>(change: (draft: Routine[]) => T): Promise<T> {
    if (this.closed) throw new Error('Routines are shutting down.');
    await this.start();
    if (this.closed) throw new Error('Routines are shutting down.');
    let result!: T;
    await this.update((draft) => { result = change(draft); return true; });
    return result;
  }

  private async update(change: (draft: Routine[]) => boolean): Promise<void> {
    if (!await this.store.update(change)) return;
    this.publish();
    this.arm();
  }

  private publish(): void {
    const summaries = this.store.snapshot().map(routineSummary);
    for (const listener of this.listeners) {
      try { listener(structuredClone(summaries)); }
      catch (error) { this.log('warn', `routines: change listener failed: ${errorMessage(error)}`); }
    }
  }

  private arm(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    if (!this.running || this.ticking) return;
    const now = this.clock.now();
    let next = this.uncommitted.size ? now + retryDelay : Infinity;
    for (const routine of this.store.snapshot()) {
      if (!routine.paused && !this.uncommitted.has(routine.id)) next = Math.min(next, routine.nextRunAt);
    }
    if (!Number.isFinite(next)) return;
    this.cancelTimer = this.clock.arm(timerDelay(next, now), () => this.wake());
  }

  private wake(): Promise<void> {
    this.cancelTimer = undefined;
    if (!this.running || this.ticking) return Promise.resolve();
    this.ticking = this.fireDue().catch((error) => this.log('error', `routines: scheduler failed: ${errorMessage(error)}`)).finally(() => {
      this.ticking = undefined;
      this.arm();
    });
    return this.ticking;
  }

  private async fireDue(): Promise<void> {
    for (const id of this.uncommitted.keys()) await this.commitFire(id);
    const due = this.store.snapshot().filter((r) => !r.paused && r.nextRunAt <= this.clock.now()).sort((a, b) => a.nextRunAt - b.nextRunAt);
    for (const { id, nextRunAt } of due) {
      if (!this.running) break;
      const routine = this.store.snapshot().find((r) => r.id === id && !r.paused && r.nextRunAt === nextRunAt);
      if (!routine || this.uncommitted.has(id)) continue;
      await this.fire(routine);
      await this.commitFire(id);
    }
  }

  private async commitFire(id: string): Promise<void> {
    const change = this.uncommitted.get(id);
    if (!change) return;
    try {
      await this.update(change);
      this.uncommitted.delete(id);
      this.deliveries.delete(id);
    } catch (error) {
      this.log('warn', `routines: ${id} fire could not be saved: ${errorMessage(error)}`);
    }
  }

  private async fire(routine: Routine): Promise<void> {
    const at = this.clock.now();
    const delivery = { sessionId: routine.sessionId, handedOff: false, idle: false };
    let state: RoutineSessionState;
    let result: RoutineOutcome['result'];
    let detail: string | undefined;
    try {
      state = this.host.state(routine.sessionId);
      if (state === 'missing') {
        this.uncommitted.set(routine.id, (draft) => {
          const index = draft.findIndex((r) => r.id === routine.id);
          if (index < 0) return false;
          draft.splice(index, 1);
          return true;
        });
        return;
      }
      if (state === 'unsupported') result = 'skipped-unsupported';
      else if (state === 'blocked') result = 'skipped-blocked';
      else if (routine.pending) result = 'skipped-pending';
      else {
        this.deliveries.set(routine.id, delivery);
        const mode = state === 'busy' ? 'queue' : 'now';
        await this.host.deliver(routine.sessionId, routine, mode, {
          signal: this.shutdown.signal,
          handOff: () => {
            this.shutdown.signal.throwIfAborted();
            delivery.handedOff = true;
          }
        });
        result = mode === 'queue' ? 'queued' : 'sent';
      }
    } catch {
      if (this.closed && !delivery.handedOff) {
        this.deliveries.delete(routine.id);
        return;
      }
      // Adapter errors can contain prompt text; don't put them in summaries or logs.
      result = 'skipped-blocked';
      detail = 'Delivery failed.';
      this.log('warn', `routines: ${routine.id} delivery failed`);
    }
    const delivered = result === 'queued' || result === 'sent';
    const now = this.clock.now();
    const next = Math.max(now + 1, afterFire(routine, Math.max(at, now)), routine.kind === 'in' ? now + retryDelay : -Infinity);
    // Keep the receipt reachable by idle until the write settles, including a retried write.
    const apply = (draft: Routine[]) => {
      const current = draft.find((r) => r.id === routine.id);
      if (!current) return false;
      if ((delivered && current.kind === 'in') || !isRoutineTimestamp(next)) {
        draft.splice(draft.indexOf(current), 1);
        return true;
      }
      if (current.nextRunAt === routine.nextRunAt) current.nextRunAt = next;
      if (delivered) {
        current.lastRunAt = at;
        current.runs = Math.min(current.runs + 1, Number.MAX_SAFE_INTEGER);
        current.pending = result === 'queued' && !delivery.idle;
      }
      current.lastOutcome = { at, result, ...(detail ? { detail } : {}) };
      return true;
    };
    this.uncommitted.set(routine.id, apply);
  }
}
