import path from 'node:path';
import { sleep } from './util/async';
import { disk, diskFs } from './util/disk-fs';
import { pathKey } from './util/paths';
import { removeTree } from './util/remove-tree';

export const SESSION_ID_ENV = 'VOCS_CODE_SESSION_ID';
export const SESSION_TEMP_DIR_ENV = 'VOCS_CODE_SESSION_TMPDIR';
const TEMP_ENV_KEYS = ['TMPDIR', 'TEMP', 'TMP', SESSION_TEMP_DIR_ENV] as const;
/** Serializes create/clean operations per session temp dir so a stop-cleanup never races a restart. */
const tempDirLanes = new Map<string, Promise<void>>();

function runInTempLane<T>(sessionDir: string, work: () => Promise<T>): Promise<T> {
  const key = pathKey(sessionDir);
  const previous = tempDirLanes.get(key) ?? Promise.resolve();
  const next = previous.then(work);
  const tail = next.then(() => undefined, () => undefined);
  tempDirLanes.set(key, tail);
  void tail.then(() => {
    if (tempDirLanes.get(key) === tail) tempDirLanes.delete(key);
  });
  return next;
}

function deleteEnvKey(env: NodeJS.ProcessEnv, target: string): void {
  delete env[target];
  // Windows treats differently cased keys as the same variable at the process boundary.
  if (process.platform === 'win32') {
    const upper = target.toUpperCase();
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === upper) delete env[key];
    }
  }
}

export function withSessionId<T extends NodeJS.ProcessEnv>(env: T, id: string): T & Record<typeof SESSION_ID_ENV, string> {
  const sessionEnv = { ...env };
  scrubInheritedSessionId(sessionEnv);
  return Object.assign(sessionEnv, { [SESSION_ID_ENV]: id });
}

/** Sets isolated per-session `TMPDIR`/`TEMP`/`TMP` (and `VOCS_CODE_SESSION_TMPDIR`) on a copy of `env`. */
export function withSessionTempDir<T extends NodeJS.ProcessEnv>(
  env: T,
  tempDir: string
): T & Record<'TMPDIR' | 'TEMP' | 'TMP' | typeof SESSION_TEMP_DIR_ENV, string> {
  const next = { ...env };
  for (const key of TEMP_ENV_KEYS) deleteEnvKey(next, key);
  return Object.assign(next, {
    TMPDIR: tempDir,
    TEMP: tempDir,
    TMP: tempDir,
    [SESSION_TEMP_DIR_ENV]: tempDir
  });
}

/** Applies both session identity and (when provisioned) isolated per-session temp directory variables. */
export function withSessionEnv<T extends NodeJS.ProcessEnv>(
  env: T,
  id: string,
  tempDir?: string
): T & Record<typeof SESSION_ID_ENV, string> & Partial<Record<'TMPDIR' | 'TEMP' | 'TMP' | typeof SESSION_TEMP_DIR_ENV, string>> {
  const base = withSessionId(env, id);
  return tempDir ? withSessionTempDir(base, tempDir) : base;
}

/** A desktop launched from a session must not pass that session's ID or temp dir to unrelated children. */
export function scrubInheritedSessionId(env = process.env): void {
  deleteEnvKey(env, SESSION_ID_ENV);
  deleteEnvKey(env, SESSION_TEMP_DIR_ENV);
}

/** Canonical per-session temporary/runtime directory path under `<userData>/sessions/<id>/tmp`. */
export function sessionTempDir(sessionDir: string): string {
  return path.join(sessionDir, 'tmp');
}

/** Provisions `<sessionDir>/tmp` safely via `diskFs` (replacing a rogue symlink/junction rather than following it). */
export function ensureSessionTempDir(sessionDir: string): Promise<string> {
  const key = pathKey(sessionDir);
  // Fast synchronous path when no temp cleanup is in-flight for this session: keeps adapter startup
  // free of an extra threadpool hop while still rejecting rogue symlinks/junctions.
  if (!tempDirLanes.has(key)) {
    const dir = sessionTempDir(sessionDir);
    try {
      let stat: import('node:fs').Stats | null = null;
      try {
        stat = disk.lstatSync(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
        disk.unlinkSync(dir);
      }
      disk.mkdirSync(dir, { recursive: true, mode: 0o700 });
      return Promise.resolve(dir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'EPERM' && code !== 'EBUSY') {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }
  return runInTempLane(sessionDir, async () => {
    const dir = sessionTempDir(sessionDir);
    const stat = await diskFs.lstat(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
      await diskFs.unlink(dir);
    }
    const retries = [25, 75, 200, undefined] as const;
    for (const wait of retries) {
      try {
        await diskFs.mkdir(dir, { recursive: true, mode: 0o700 });
        return dir;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (wait === undefined || (code !== 'ENOENT' && code !== 'EPERM' && code !== 'EBUSY')) throw error;
        await sleep(wait);
      }
    }
    return dir;
  });
}

/**
 * Removes `<sessionDir>/tmp` via junction/symlink-safe `removeTree` + `diskFs`.
 * Returns true if the directory existed and was removed, false if it was already absent or skipped.
 */
export function cleanSessionTempDir(sessionDir: string, shouldProceed?: () => boolean): Promise<boolean> {
  return runInTempLane(sessionDir, async () => {
    if (shouldProceed && !shouldProceed()) return false;
    const dir = sessionTempDir(sessionDir);
    const exists = await diskFs.lstat(dir).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (!exists) return false;
    await removeTree(dir);
    return true;
  });
}
