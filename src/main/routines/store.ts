import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isRoutineOutcome, isRoutineTimestamp, MAX_ROUTINES_PER_SESSION, ROUTINE_ID, validateRoutineInput, type Routine } from '../../shared/routines';
import type { Logger } from '../log';
import { errorMessage } from '../util/async';
import { readJson, writeJson } from '../util/fs';

export function newRoutineId(routines: readonly Routine[]): string {
  let id: string;
  do { id = `r_${randomBytes(8).toString('hex')}`; } while (routines.some((routine) => routine.id === id));
  return id;
}

function parseRecord(value: unknown): Routine | undefined {
  if (!value || typeof value !== 'object') return;
  const { id, sessionId, createdAt, nextRunAt, lastRunAt, runs, paused, pending, lastOutcome } = value as Partial<Routine>;
  if (typeof id !== 'string' || !ROUTINE_ID.test(id) || typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(sessionId) ||
      !isRoutineTimestamp(createdAt) || !isRoutineTimestamp(nextRunAt) || (lastRunAt !== undefined && !isRoutineTimestamp(lastRunAt)) ||
      typeof runs !== 'number' || !Number.isSafeInteger(runs) || runs < 0 || typeof paused !== 'boolean' || typeof pending !== 'boolean' ||
      (lastOutcome !== undefined && !isRoutineOutcome(lastOutcome))) return;
  try {
    const input = validateRoutineInput(value);
    return { ...input, id, sessionId, createdAt, nextRunAt, runs, paused, pending,
      ...(lastRunAt === undefined ? {} : { lastRunAt }),
      ...(lastOutcome === undefined ? {} : { lastOutcome: { at: lastOutcome.at, result: lastOutcome.result, ...(lastOutcome.detail === undefined ? {} : { detail: lastOutcome.detail }) } }) };
  } catch {
    return undefined;
  }
}

export class RoutineStore {
  readonly file: string;
  private routines: Routine[] = [];
  private loaded?: Promise<void>;
  private chain = Promise.resolve();

  constructor(userData: string, private readonly log: Logger) {
    this.file = path.join(userData, 'routines.json');
  }

  private load(): Promise<void> {
    this.loaded ??= readJson<unknown>(this.file, { version: 1, routines: [] }, { log: this.log }).then(async (raw) => {
      if (!raw || typeof raw !== 'object' || !('version' in raw) || raw.version !== 1 || !('routines' in raw) || !Array.isArray(raw.routines)) {
        const backup = `${this.file}.corrupt-${Date.now()}`;
        const reason = 'Unsupported routines.json format; using defaults';
        try {
          await fs.copyFile(this.file, backup);
          this.log('warn', `${reason}; backed up to ${backup}`);
        } catch (error) {
          this.log('warn', `${reason}; could not back up: ${errorMessage(error)}`);
        }
        return;
      }
      const ids = new Set<string>();
      const counts = new Map<string, number>();
      for (const [index, value] of raw.routines.entries()) {
        const routine = parseRecord(value);
        const count = routine ? counts.get(routine.sessionId) ?? 0 : 0;
        if (!routine || ids.has(routine.id) || count >= MAX_ROUTINES_PER_SESSION) {
          this.log('warn', `routines: dropped invalid, duplicate or excess record at index ${index}`);
          continue;
        }
        ids.add(routine.id);
        counts.set(routine.sessionId, count + 1);
        this.routines.push(routine);
      }
    });
    return this.loaded;
  }

  async list(): Promise<Routine[]> {
    await this.load();
    return this.snapshot();
  }

  /** Current snapshot, including a startup rebase that could not be saved yet. Call after load. */
  snapshot(): Routine[] {
    return structuredClone(this.routines);
  }

  update(change: (draft: Routine[]) => boolean): Promise<boolean> {
    return this.apply(change, false);
  }

  /** Keep the startup rebase in memory on write failure; the next mutation saves the full draft. */
  rebaseOnStartup(change: (draft: Routine[]) => boolean): Promise<boolean> {
    return this.apply(change, true);
  }

  private apply(change: (draft: Routine[]) => boolean, keepOnWriteFailure: boolean): Promise<boolean> {
    const run = this.chain.then(async () => {
      await this.load();
      const draft = this.snapshot();
      if (!change(draft)) return false;
      try {
        await writeJson(this.file, { version: 1, routines: draft });
      } catch (error) {
        if (!keepOnWriteFailure) throw error;
        this.log('warn', `routines: startup rebase could not be saved; using in-memory state: ${errorMessage(error)}`);
      }
      this.routines = draft;
      return true;
    });
    this.chain = run.then(() => {}, () => {});
    return run;
  }
}
