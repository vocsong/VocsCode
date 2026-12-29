import { appendFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { IpcChannel } from '../shared/ipc';

type Signal = 'lostWindows' | 'resize' | 'imageMissing' | 'syncClear' | 'syncManifest' | 'syncSnapshot' | 'syncPart' | 'syncCommit' | 'stall';
type Burst = { count: number; first: number; last: number; maxMs: number };
type Span = { channel: IpcChannel; start: number; ms: number };

// Only registered channel names and numeric measurements cross this boundary. Never pass requests or errors.
export class Incidents {
  private counts = new Map<Signal, Burst>();
  private sync?: Span;
  private elapsed?: Span;
  private worst?: { end: number; lagMs: number; processCpuMs: number; sync?: Span; elapsed?: Span };

  hit(signal: Signal, ms = 0, count = 1): void {
    const now = Date.now();
    const burst = this.counts.get(signal) ?? { count: 0, first: now, last: now, maxMs: 0 };
    burst.count += count;
    burst.last = now;
    burst.maxMs = Math.max(ms, burst.maxMs);
    this.counts.set(signal, burst);
  }

  handler(channel: IpcChannel, start: number, synchronous: boolean): void {
    const ms = Date.now() - start;
    const key = synchronous ? 'sync' : 'elapsed';
    if (ms >= 50 && ms > (this[key]?.ms ?? 0)) this[key] = { channel, start, ms };
  }

  tick(lagMs: number, processCpuMs: number): void {
    if (lagMs > 0) {
      this.hit('stall', lagMs);
      if (!this.worst || lagMs > this.worst.lagMs) {
        this.worst = { end: Date.now(), lagMs, processCpuMs, sync: this.sync, elapsed: this.elapsed };
      }
    }
    this.sync = this.elapsed = undefined;
  }

  take(version: string, run: number): string | undefined {
    if (!this.counts.size) return;
    const line = JSON.stringify({ version, run, counts: Object.fromEntries(this.counts), worst: this.worst });
    this.counts.clear();
    this.worst = undefined;
    return `${line}\n`;
  }
}

export const incidents = new Incidents();

// Serialized, one outstanding write at most. A slow disk stretches the aggregation window.
export function incidentWriter(dir: string, version: string, source = incidents, limit = 2 ** 21) {
  const file = join(dir, 'incidents.jsonl');
  const run = Date.now();
  let writing: Promise<void> | undefined;
  const write = async (line: string): Promise<void> => {
    try {
      const size = (await stat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      }))?.size ?? 0;
      if (size + Buffer.byteLength(line) > limit) {
        await rm(`${file}.7`, { force: true });
        for (let i = 6; i >= 0; i--) {
          await rename(i ? `${file}.${i}` : file, `${file}.${i + 1}`).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
          });
        }
      }
      await appendFile(file, line, { mode: 0o600 });
    } catch {
      // Only keep a marker, not an unbounded backlog of failed writes.
      source.hit('lostWindows');
    }
  };
  return async (drain = false): Promise<void> => {
    if (drain) await writing;
    if (writing) return;
    const line = source.take(version, run);
    if (line) {
      writing = write(line).finally(() => { writing = undefined; });
      await writing;
    }
  };
}
