/**
 * When the app's own work may start: what the user started first, then what waits longest, and only while the computer
 * has something left. One reviewer at a time stays the limit. It allows nothing that isn't allowed already, and off it
 * changes nothing.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';

export interface Waiting { id: string; at: number; mine: boolean }

/**
 * The user's own goes ahead of what waits longer, but never twice in a row: then the one that waits longest has its
 * turn. So nothing waits forever, without a time anybody would have to choose.
 */
export class StartOrder {
  /** The one that was passed over last. */
  private passed?: string | undefined;

  sort<T extends Waiting>(waiting: readonly T[]): T[] {
    const oldest = [...waiting].sort((a, b) => a.at - b.at);
    const owed = oldest.find(({ id }) => id === this.passed);
    const rest = oldest.filter((entry) => entry !== owed);
    return [...(owed ? [owed] : []), ...rest.filter(({ mine }) => mine), ...rest.filter(({ mine }) => !mine)];
  }

  started(id: string, waiting: readonly Waiting[]): void {
    const own = waiting.find((entry) => entry.id === id);
    const first = [...waiting].sort((a, b) => a.at - b.at)[0];
    this.passed = own && first && first.id !== id && first.at < own.at ? first.id : undefined;
  }
}

/** What is free right now. Undefined: it can't be told, which holds up nothing. */
export interface Machine { /** Share of all processors at work, 0 to 1. */ busy?: number | undefined; processors: number; memory?: number | undefined; disk?: number | undefined }

/** Kept free for the user. Proposed, not measured: only so much that the computer stays usable. */
export const KEPT_FREE = { processors: 1, memory: 2 * 1024 ** 3, disk: 5 * 1024 ** 3 } as const;

/** Why nothing more starts by itself now. */
export function isShort({ busy, processors, memory, disk }: Machine): string | undefined {
  if (disk !== undefined && disk < KEPT_FREE.disk) return 'The disk is almost full.';
  if (memory !== undefined && memory < KEPT_FREE.memory) return 'There is little memory left.';
  if (busy !== undefined && processors > KEPT_FREE.processors && (1 - busy) * processors < KEPT_FREE.processors) return 'The processor is busy.';
  return undefined;
}

const times = () => os.cpus().reduce((sum, { times: { idle, ...work } }) => ({ idle: sum.idle + idle, all: sum.all + idle + Object.values(work).reduce((a, b) => a + b, 0) }), { idle: 0, all: 0 });

export async function readMachine(folder: string): Promise<Machine> {
  const before = times();
  const [disk] = await Promise.all([
    fs.statfs(folder).then(({ bavail, bsize }) => bavail * bsize, () => undefined),
    new Promise((resolve) => { setTimeout(resolve, 250); })
  ]);
  const after = times();
  const all = after.all - before.all;
  return { processors: os.cpus().length, memory: os.freemem(), disk, busy: all > 0 ? 1 - (after.idle - before.idle) / all : undefined };
}
