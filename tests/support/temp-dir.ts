/** Temporary folders for tests, gone again once the test is over. */
import { mkdtempSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach } from 'vitest';
import { removeTree } from '../../src/main/util/remove-tree';

/** A new empty folder, by its real path: Git and the app name it that way, also where the system's own temp folder is a short name or a link. */
export function makeTempDir(prefix: string): string {
  return realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/**
 * Call once at the top of a file or a `describe`. What it returns makes a new folder each time.
 *
 * They are deleted after each test, or after the last one with `keep: 'all'`. Windows can hold a file a moment longer
 * than the program that had it open, so a deletion is tried again for a few seconds, and fails the test after that.
 * Hooks run last in, first out: an `afterEach` below this call still finds the folders.
 */
export function createTempDirs(prefix: string, { keep = 'each' }: { keep?: 'each' | 'all' } = {}): () => string {
  const dirs: string[] = [];
  (keep === 'all' ? afterAll : afterEach)(async () => { await Promise.all(dirs.splice(0).map((dir) => removeTree(dir))); });
  return () => {
    const dir = makeTempDir(prefix);
    dirs.push(dir);
    return dir;
  };
}
