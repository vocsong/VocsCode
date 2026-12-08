/**
 * Local store for context trace records (Context Engineering Engine, slice CE1).
 *
 * Metadata only: the records are validated by `parseContextTrace` before they get here, so a
 * line never holds prompt text, tool output, paths or credentials. The file lives in the
 * session's own folder in the app profile, never in a repository. Writes are queued and
 * bounded; a full store or a failed write drops records and counts them, and nothing here can
 * delay or fail the session that produced them.
 *
 * A write that fails part-way is cut back to the file's size before it, so the file stays whole
 * lines. If even that fails, the store stops writing for the rest of the session rather than
 * appending to a torn line.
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

/** The file operations the store needs; tests inject failures here. */
export interface TraceFileIo {
  size(file: string): Promise<number>;
  append(file: string, text: string): Promise<void>;
  truncate(file: string, size: number): Promise<void>;
}

const nodeIo: TraceFileIo = {
  size: (file) => fs.stat(file).then((stat) => stat.size, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }),
  append: async (file, text) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, text, { encoding: 'utf8', mode: 0o600 });
  },
  // Nothing to cut back when the failed write never created the file.
  truncate: (file, size) => fs.truncate(file, size).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  }),
};

export const CONTEXT_TRACE_FILE = 'context-trace.jsonl';
export const CONTEXT_TRACE_LIMITS = { records: 5_000, bytes: 4 * 1024 * 1024, queued: 256 } as const;

export class JsonlContextTraceStore implements ContextTraceStore {
  private queue: string[] = [];
  private writing: Promise<void> = Promise.resolve();
  private records = 0;
  private broken = false;
  private sized: Promise<void>;
  dropped = 0;

  constructor(readonly file: string, private readonly log: (message: string) => void = () => {},
    private readonly limits: { records: number; bytes: number; queued: number } = CONTEXT_TRACE_LIMITS,
    private readonly io: TraceFileIo = nodeIo) {
    // A resumed session continues its file; count what is already there against the limits.
    this.sized = fs.readFile(file, 'utf8').then((text) => {
      this.records = text.split('\n').filter(Boolean).length;
    }, () => undefined);
  }

  static forSession(sessionDir: string, log?: (message: string) => void): JsonlContextTraceStore {
    return new JsonlContextTraceStore(path.join(sessionDir, CONTEXT_TRACE_FILE), log);
  }

  append(record: ContextTrace): void {
    if (this.broken || this.queue.length >= this.limits.queued) {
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
      if (this.broken) {
        this.dropped += batch.length;
        continue;
      }
      let before: number;
      try {
        before = await this.io.size(this.file);
      } catch {
        this.dropped += batch.length;
        this.log('could not read the context trace size; records dropped');
        continue;
      }
      let text = '';
      let size = before;
      let kept = 0;
      for (const line of batch) {
        const bytes = Buffer.byteLength(line, 'utf8');
        if (this.records + kept + 1 > this.limits.records || size + bytes > this.limits.bytes) {
          this.dropped++;
          continue;
        }
        kept++;
        size += bytes;
        text += line;
      }
      if (!text) continue;
      try {
        await this.io.append(this.file, text);
        this.records += kept;
      } catch {
        this.dropped += kept;
        try {
          await this.io.truncate(this.file, before);
          this.log('could not write the context trace; records dropped');
        } catch {
          // A torn line may remain; never append after it.
          this.broken = true;
          this.log('could not write or repair the context trace; tracing stopped for this session');
        }
      }
    }
  }
}
