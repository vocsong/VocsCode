/** Deletes a folder and everything in it. The one place that does so for folders the app did not fill itself. */
import path from 'node:path';
import { sleep } from './async';
import { diskFs as fs } from './disk-fs';
import { pathKey } from './paths';

/** Another program can hold a file a moment longer. The whole tree is tried again after each wait, never each level on its own: `fs.rm` does that, and hours pass before a file deep down is given up on. */
const TRY_AGAIN_MS = [100, 300, 800, 2000];
const PASSING = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE', 'ENFILE']);
const AT_ONCE = 32;

export interface RemoveTreeOptions {
  /** Called each time something is gone or a folder was read. */
  progress?: () => void;
  /** Starts nothing more once aborted. It still waits for what the system is doing right then. */
  signal?: AbortSignal;
}

/** Deletions under way, so two never work on one folder. */
const active = new Map<string, { done: Promise<void>; signal?: AbortSignal }>();

/** One go at everything. Returns the first thing that would not go. */
async function sweep(target: string, { progress, signal }: RemoveTreeOptions): Promise<NodeJS.ErrnoException | undefined> {
  let failure: NodeJS.ErrnoException | undefined;
  const attempt = async (step: () => Promise<unknown>): Promise<void> => {
    if (signal?.aborted) return;
    try {
      await step();
      progress?.();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failure ??= error as NodeJS.ErrnoException;
    }
  };
  const folders: string[] = [];
  const pending = [target];
  while (pending.length && !signal?.aborted) {
    await Promise.all(pending.splice(0, AT_ONCE).map((folder) => attempt(async () => {
      // A link is removed as a link, whatever it points at, and so is one that took a folder's place meanwhile.
      if (!(await fs.lstat(folder)).isDirectory()) { await fs.unlink(folder); return; }
      folders.push(folder);
      const rest: string[] = [];
      for (const entry of await fs.readdir(folder, { withFileTypes: true })) (entry.isDirectory() ? pending : rest).push(path.join(folder, entry.name));
      await Promise.all(rest.map((file) => attempt(() => fs.unlink(file))));
    })));
  }
  for (const folder of folders.reverse()) await attempt(() => fs.rmdir(folder));
  signal?.throwIfAborted();
  return failure;
}

/** `removeTree` for whoever has the folder to itself already, by `alone`. */
export async function removeAll(target: string, options: RemoveTreeOptions): Promise<void> {
  for (const wait of [...TRY_AGAIN_MS, undefined]) {
    const failure = await sweep(target, options);
    if (!failure) return;
    if (wait === undefined || !PASSING.has(failure.code ?? '')) throw failure;
    await sleep(wait);
  }
}

/** Runs a deletion of `target` once no other one is at work on it. */
export async function alone(target: string, { signal }: RemoveTreeOptions, work: () => Promise<void>): Promise<void> {
  const key = pathKey(target);
  for (let before = active.get(key); before; before = active.get(key)) {
    if (before.signal?.aborted) throw new Error('An earlier try to delete this folder has not let go of it yet. Restart Vocs Code, then try again.');
    signal?.throwIfAborted();
    const givenUp = AbortSignal.any([signal, before.signal].filter((one) => one !== undefined));
    await Promise.race([before.done, new Promise<void>((resolve) => { givenUp.addEventListener('abort', () => resolve(), { once: true }); })]);
  }
  signal?.throwIfAborted();
  const run = work();
  const done = run.then(() => undefined, () => undefined).finally(() => { active.delete(key); });
  active.set(key, { done, ...(signal ? { signal } : {}) });
  return run;
}

/** Nothing there is no failure. Links go as links, and what they point at stays. */
export function removeTree(target: string, options: RemoveTreeOptions = {}): Promise<void> {
  return alone(target, options, () => removeAll(target, options));
}
