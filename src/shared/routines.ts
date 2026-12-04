export interface RoutineInput {
  name: string;
  prompt: string;
  kind: 'every' | 'at' | 'in';
  spec: string;
}

const outcomes = ['sent', 'queued', 'skipped-pending', 'skipped-blocked', 'skipped-unsupported', 'dropped-expired'] as const;
export interface RoutineOutcome {
  at: number;
  result: typeof outcomes[number];
  detail?: string;
}

export interface Routine extends RoutineInput {
  id: string;
  sessionId: string;
  createdAt: number;
  nextRunAt: number;
  lastRunAt?: number;
  runs: number;
  paused: boolean;
  pending: boolean;
  lastOutcome?: RoutineOutcome;
}

export type RoutineSummary = Omit<Routine, 'prompt'>;

export const ROUTINES_CHANNEL = 'desktop:routines';
export const ROUTINES_CHANGED = 'routines:changed';
export interface RoutinesBridge {
  list(sessionId: string): Promise<RoutineSummary[]>;
  listAll(): Promise<RoutineSummary[]>;
  pause(sessionId: string, id: string): Promise<RoutineSummary>;
  resume(sessionId: string, id: string): Promise<RoutineSummary>;
  remove(sessionId: string, id: string): Promise<void>;
  onChanged(listener: (routines: RoutineSummary[]) => void): () => void;
}

export const MAX_ROUTINES_PER_SESSION = 20;
export const ROUTINE_ID = /^r_[a-f0-9]{16}$/;
const minute = 60_000;
const hour = 60 * minute;
const maxTimestamp = 8_640_000_000_000_000;
const maxTimerDelay = 2_147_483_647;
const dailyPattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export function duration(spec: string): number {
  const match = /^(\d+)(s|m|h)$/.exec(spec);
  if (!match || match[0] !== spec) return NaN;
  return Number(match[1]) * (match[2] === 'h' ? hour : match[2] === 'm' ? minute : 1000);
}

export function nextFrom(kind: RoutineInput['kind'], spec: string, now: number, strictlyFuture = false): number {
  if (kind !== 'at') return now + duration(spec);
  const hours = Number(spec.slice(0, 2));
  const minutes = Number(spec.slice(3));
  const next = new Date(now);
  const today = next.setHours(hours, minutes, 0, 0);
  if (today < now || (strictlyFuture && today === now)) {
    next.setTime(now);
    next.setDate(next.getDate() + 1);
    next.setHours(hours, minutes, 0, 0);
  }
  return next.getTime();
}

export function afterFire(routine: Pick<Routine, 'kind' | 'spec' | 'nextRunAt'>, now: number): number {
  if (routine.kind !== 'every') return nextFrom(routine.kind, routine.spec, now, true);
  const step = duration(routine.spec);
  // Keep the cadence, skipping slots missed while the event loop was asleep.
  return routine.nextRunAt + (Math.floor((now - routine.nextRunAt) / step) + 1) * step;
}

export function timerDelay(nextRunAt: number, now: number): number {
  return Math.min(maxTimerDelay, Math.max(0, nextRunAt - now));
}

export function isRoutineTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && Math.abs(value) <= maxTimestamp;
}

export function isRoutineOutcome(value: unknown): value is RoutineOutcome {
  return !!value && typeof value === 'object' && 'at' in value && isRoutineTimestamp(value.at) &&
    'result' in value && outcomes.some((result) => result === value.result) &&
    (!('detail' in value) || (typeof value.detail === 'string' && value.detail.length <= 200));
}

export function validateRoutineInput(value: unknown): RoutineInput {
  if (!value || typeof value !== 'object') throw new Error('Invalid routine input.');
  const { name, prompt, kind, spec } = value as Partial<RoutineInput>;
  if (typeof name !== 'string' || !name.trim() || name.length > 60) throw new Error('Routine name must be 1–60 characters.');
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4000) throw new Error('Routine prompt must be 1–4000 characters.');
  if (typeof spec !== 'string') throw new Error('A routine needs a schedule.');
  const ms = duration(spec);
  if (kind === 'every') {
    if (!(ms >= minute && ms <= 24 * hour)) throw new Error('Use an interval from 1 minute to 24 hours (e.g. 5m).');
  } else if (kind === 'at') {
    if (spec.length !== 5 || !dailyPattern.test(spec)) throw new Error('Use HH:MM in local time.');
  } else if (kind === 'in') {
    if (!isRoutineTimestamp(ms)) throw new Error('Use a one-shot delay in seconds, minutes or hours (e.g. 45s).');
  } else {
    throw new Error('Routine kind must be every, at or in.');
  }
  return { name, prompt, kind, spec };
}

export function routineSummary({ prompt: _prompt, ...summary }: Routine): RoutineSummary {
  return summary;
}
