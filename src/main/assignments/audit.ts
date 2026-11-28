/**
 * The Assignments audit log: one JSON line per change, appended to a segment file per UTC month
 * (`<dir>/YYYY-MM.jsonl`). Lines are never rewritten. Retention removes whole segments once every
 * line in them is older than the retention window, so history is only ever appended or expired a
 * month at a time. No Electron imports.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AssignmentEvent } from '../../shared/assignments';
import type { Logger } from '../log';
import { appendLine, readJsonl } from '../util/fs';

const SEGMENT = /^(\d{4})-(\d{2})\.jsonl$/;
const DAY_MS = 86_400_000;

export class AssignmentAuditLog {
  constructor(
    private readonly dir: string,
    private readonly log: Logger
  ) {}

  /** The segment a moment belongs to. */
  segmentFile(at: number): string {
    const d = new Date(at);
    return path.join(this.dir, `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}.jsonl`);
  }

  async append(event: AssignmentEvent): Promise<void> {
    await appendLine(this.segmentFile(event.at), JSON.stringify(event));
  }

  /** Every readable event, oldest segment first; a torn or foreign line is skipped. */
  async read(filter: (event: AssignmentEvent) => boolean = () => true): Promise<AssignmentEvent[]> {
    const out: AssignmentEvent[] = [];
    for (const name of await this.segments()) {
      for (const raw of await readJsonl<unknown>(path.join(this.dir, name), { log: this.log })) {
        if (isEvent(raw) && filter(raw)) out.push(raw);
      }
    }
    return out;
  }

  /**
   * Deletes the segments whose month ended more than `retentionDays` before `now`. Returns the
   * names it removed.
   */
  async prune(retentionDays: number, now: number): Promise<string[]> {
    const cutoff = now - retentionDays * DAY_MS;
    const removed: string[] = [];
    for (const name of await this.segments()) {
      const m = SEGMENT.exec(name)!;
      const monthEnd = Date.UTC(Number(m[1]), Number(m[2]), 1);
      if (monthEnd > cutoff) continue;
      try {
        await fs.rm(path.join(this.dir, name), { force: true });
        removed.push(name);
      } catch (e) {
        this.log('warn', `assignments: could not expire audit segment ${name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return removed;
  }

  private async segments(): Promise<string[]> {
    try {
      return (await fs.readdir(this.dir)).filter((name) => SEGMENT.test(name)).sort();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.log('warn', `assignments: could not list the audit log: ${e instanceof Error ? e.message : String(e)}`);
      return [];
    }
  }
}

function isEvent(raw: unknown): raw is AssignmentEvent {
  if (!raw || typeof raw !== 'object') return false;
  const e = raw as Partial<AssignmentEvent>;
  return e.v === 1 && typeof e.id === 'string' && typeof e.at === 'number' && typeof e.type === 'string' && typeof e.assignmentId === 'string' && typeof e.rev === 'number';
}
