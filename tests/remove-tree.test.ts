/** Deleting a whole folder: links stay links, one stubborn file costs seconds and not hours, and two tries never meet. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Steps, Stuck } from '../src/main/bots/steps';
import { removeTree } from '../src/main/util/remove-tree';

let base: string;
beforeEach(async () => { base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-remove-'))); });
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(base, { recursive: true, force: true });
});

const there = (target: string) => fs.lstat(target).then(() => true, () => false);
/** `depth` folders inside each other, with a file in each. Returns the files, deepest last. */
async function nest(name: string, depth: number): Promise<string[]> {
  const files: string[] = [];
  let dir = path.join(base, name);
  for (let level = 0; level < depth; level++) {
    dir = path.join(dir, `level-${level}`);
    await fs.mkdir(dir, { recursive: true });
    files.push(path.join(dir, 'file.txt'));
    await fs.writeFile(files.at(-1)!, 'x');
  }
  return files;
}
const busy = (file: string) => Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${file}'`), { code: 'EBUSY', path: file });

describe('removeTree', () => {
  it('deletes everything, read-only files too, and takes nothing there for done', async () => {
    const files = await nest('tree', 5);
    await fs.chmod(files[2]!, 0o444);
    await removeTree(path.join(base, 'tree'));
    expect(await there(path.join(base, 'tree'))).toBe(false);
    await removeTree(path.join(base, 'tree'));
    await fs.writeFile(path.join(base, 'one.txt'), 'x');
    await removeTree(path.join(base, 'one.txt'));
    expect(await there(path.join(base, 'one.txt'))).toBe(false);
  });

  it('removes links as links, also when the folder itself is one', async () => {
    const [kept] = await nest('elsewhere', 1);
    await fs.mkdir(path.join(base, 'tree', 'deep'), { recursive: true });
    await fs.symlink(path.dirname(kept!), path.join(base, 'tree', 'deep', 'link'), 'junction');
    await removeTree(path.join(base, 'tree'));
    expect(await there(path.join(base, 'tree'))).toBe(false);
    expect(await there(kept!)).toBe(true);
    await fs.symlink(path.dirname(kept!), path.join(base, 'whole'), 'junction');
    await removeTree(path.join(base, 'whole'));
    expect(await there(path.join(base, 'whole'))).toBe(false);
    expect(await there(kept!)).toBe(true);
  });

  it('gives up on a file deep down after a few tries of the whole tree, and names it', async () => {
    const files = await nest('tree', 6);
    const locked = files.at(-1)!;
    const { unlink } = fs;
    let tries = 0;
    vi.spyOn(fs, 'unlink').mockImplementation(async (target) => { if (target === locked) { tries++; throw busy(locked); } return unlink(target); });
    await expect(removeTree(path.join(base, 'tree'))).rejects.toMatchObject({ code: 'EBUSY', path: locked });
    expect(tries).toBe(5);
    expect(await Promise.all(files.map(there)), 'the rest is gone').toEqual([false, false, false, false, false, true]);
  });

  it('gets rid of a file that was only held for a moment', async () => {
    const files = await nest('tree', 3);
    const { unlink } = fs;
    let tries = 0;
    vi.spyOn(fs, 'unlink').mockImplementation(async (target) => { if (target === files[2] && ++tries < 3) throw busy(files[2]); return unlink(target); });
    await removeTree(path.join(base, 'tree'));
    expect(await there(path.join(base, 'tree'))).toBe(false);
  });

  it('never works on one folder twice at a time, and not at all while an abandoned try holds on', async () => {
    const [file] = await nest('tree', 1);
    const { unlink } = fs;
    let free: () => void = () => undefined;
    let until = new Promise<void>((resolve) => { free = resolve; });
    let now = 0;
    let most = 0;
    vi.spyOn(fs, 'unlink').mockImplementation(async (target) => { most = Math.max(most, ++now); try { await until; return await unlink(target); } finally { now--; } });
    const both = [removeTree(path.join(base, 'tree')), removeTree(path.join(base, process.platform === 'win32' ? 'TREE' : 'tree'))];
    await vi.waitFor(() => expect(now).toBe(1));
    free();
    await Promise.all(both);
    expect(most).toBe(1);

    await nest('tree', 1);
    until = new Promise<void>((resolve) => { free = resolve; });
    const over = new AbortController();
    const abandoned = removeTree(path.join(base, 'tree'), { signal: over.signal });
    await vi.waitFor(() => expect(now).toBe(1));
    over.abort(new Error('Given up.'));
    await expect(removeTree(path.join(base, 'tree'))).rejects.toThrow('has not let go');
    expect(now).toBe(1);
    free();
    await expect(abandoned).rejects.toThrow('Given up.');
    expect(await there(path.dirname(file!)), 'it started nothing more').toBe(true);
    await removeTree(path.join(base, 'tree'));
    expect(await there(path.join(base, 'tree'))).toBe(false);
  });
});

describe('Steps', () => {
  it('lets a slow deletion finish that keeps getting somewhere, however long it takes', async () => {
    await nest('tree', 8);
    const { unlink } = fs;
    vi.spyOn(fs, 'unlink').mockImplementation(async (target) => { await new Promise((resolve) => setTimeout(resolve, 150)); return unlink(target); });
    const steps = new Steps(600);
    const from = Date.now();
    await steps.watch(() => removeTree(path.join(base, 'tree'), { signal: steps.signal, progress: steps.moved }));
    expect(Date.now() - from, 'longer than it may stand still').toBeGreaterThan(900);
    expect(await there(path.join(base, 'tree'))).toBe(false);
  });

  it('gives up what stands still, but not what only waits for its turn', async () => {
    const steps = new Steps(100);
    let free: () => void = () => undefined;
    let settled = false;
    const run = steps.watch(async () => {
      steps.pause();
      await new Promise((resolve) => setTimeout(resolve, 300));
      steps.resume();
      steps.next('asking the disk');
      await new Promise<void>((resolve) => { free = resolve; });
      steps.next('something it must not start any more');
    });
    await expect(run).rejects.toThrow(Stuck);
    await expect(run).rejects.toThrow('stuck while asking the disk');
    void steps.settled().then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    free();
    await vi.waitFor(() => expect(settled).toBe(true));
  });
});
