/**
 * Local store for context trace records (Context Engineering Engine, slice CE1).
 *
 * Metadata only: the records are validated by `parseContextTrace` before they get here, so a
 * line never holds prompt text, tool output, paths or credentials. The file lives in the
 * session's own folder in the app profile, never in a repository. Writes are queued and
 * bounded; a full store or a failed write drops records and counts them, and nothing here can
 * delay or fail the session that produced them.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ContextTrace } from '../../../resources/pi/context-trace';

export interface ContextTraceStore {
  append(record: ContextTrace): void;
  /** Resolves once every accepted record has been written or dropped. */
  flush(): Promise<void>;
  readonly dropped: number;
}

export const CONTEXT_TRACE_FILE = 'context-trace.jsonl';
export const CONTEXT_TRACE_LIMITS = { records: 5_000, bytes: 4 * 1024 * 1024, queued: 256 } as const;

export class JsonlContextTraceStore implements ContextTraceStore {
  private queue: string[] = [];
  private writing: Promise<void> = Promise.resolve();
  private records = 0;
  private bytes = 0;
  private sized: Promise<void>;
  dropped = 0;

  constructor(readonly file: string, private readonly log: (message: string) => void = () => {},
    private readonly limits: { records: number; bytes: number; queued: number } = CONTEXT_TRACE_LIMITS) {
    // A resumed session continues its file; count what is already there against the limits.
    this.sized = fs.readFile(file, 'utf8').then((text) => {
      this.bytes = Buffer.byteLength(text, 'utf8');
      this.records = text.split('\n').filter(Boolean).length;
    }, () => undefined);
  }

  static forSession(sessionDir: string, log?: (message: string) => void): JsonlContextTraceStore {
    return new JsonlContextTraceStore(path.join(sessionDir, CONTEXT_TRACE_FILE), log);
  }

  append(record: ContextTrace): void {
    if (this.queue.length >= this.limits.queued) {
      this.dropped++;
      return;
    }
    this.queue.push(JSON.stringify(record) + '\n');
    if (this.queue.length === 1) this.writing = this.writing.then(() => this.drain());
  }

  flush(): Promise<void> {
    return this.writing;
  }

  private async drain(): Promise<void> {
    await this.sized;
    while (this.queue.length) {
      const batch = this.queue.splice(0);
      let text = '';
      for (const line of batch) {
        const size = Buffer.byteLength(line, 'utf8');
        if (this.records + 1 > this.limits.records || this.bytes + size > this.limits.bytes) {
          this.dropped++;
          continue;
        }
        this.records++;
        this.bytes += size;
        text += line;
      }
      if (!text) continue;
      try {
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        await fs.appendFile(this.file, text, { encoding: 'utf8', mode: 0o600 });
      } catch {
        const lost = text.split('\n').filter(Boolean).length;
        this.records -= lost;
        this.bytes -= Buffer.byteLength(text, 'utf8');
        this.dropped += lost;
        this.log('could not write the context trace; records dropped');
      }
    }
  }
}
