/** The folder that holds a reviewer's copy of a sign-in: only this user can open it, and it never outlives the review by more than the app's next start. */
import { constants, existsSync, promises as fs, lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { runCapture } from '../runtime';
import { sessionTempDir } from '../session-env';
import { errorMessage, sleep } from '../util/async';

const NAME = 'pi-profile';
/** Among a session's temporary files, which are cleared with it as well. */
export const reviewFolder = (tempDir: string): string => path.join(tempDir, NAME);

/** Empty, and closed to everybody else before anything is in it. A folder in the app's data can be open to more people than the user knows. */
export async function makeReviewFolder(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') return;
  const tool = (name: string) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name);
  const [sid] = /S-1-[\d-]+/.exec((await runCapture(tool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { timeoutMs: 10_000 })).stdout) ?? [];
  const icacls = (...args: string[]) => runCapture(tool('icacls.exe'), [dir, ...args], { timeoutMs: 10_000 });
  // A new folder can have entries of its own beside the inherited ones: the first call drops those, the second the others.
  const locked = sid && (await icacls('/reset')).code === 0 && (await icacls('/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`)).code === 0
    && ((await icacls()).stdout.match(/:\(/g) ?? []).length === 1;
  if (!locked) {
    await fs.rm(dir, { recursive: true, force: true });
    throw new Error('Windows did not let the app lock the folder for the reviewer’s sign-in, so nothing was put there. Nothing was sent.');
  }
}

export async function writeReviewFile(dir: string, name: string, value: object): Promise<void> {
  const handle = await fs.open(path.join(dir, name), 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(value), 'utf8'); } finally { await handle.close(); }
}

/** What the app writes a sign-in to: a provider in the models files can carry a key or a header of its own. Also what Pi keeps beside them under a longer name. */
const SIGN_IN_FILES = ['auth.json', 'models.json', 'models-store.json'];
const MAY_HOLD_SIGN_IN = /^(?:auth|models|models-store)\.json/i;
const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/** Deletes the file, or else empties it. False: what is in it is still there. Never follows a link, and never empties a file that has a second name elsewhere. */
async function wipe(file: string): Promise<boolean> {
  try {
    await fs.unlink(file);
    return true;
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return true;
  }
  try {
    const found = await fs.lstat(file, { bigint: true });
    // A link or a folder of that name is no copy the app made. What it leads to is not ours.
    if (!found.isFile()) return true;
    if (found.nlink !== 1n) return false;
    const handle = await fs.open(file, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
    try {
      // Windows can't be told not to follow a link, so this makes sure that it is still the same file.
      const opened = await handle.stat({ bigint: true });
      if (opened.ino !== found.ino || opened.nlink !== 1n) return false;
      await handle.truncate(0);
      return true;
    } finally { await handle.close(); }
  } catch (error) {
    return codeOf(error) === 'ENOENT';
  }
}

/** False: a sign-in may still be in there. */
async function wipeSignIn(dir: string): Promise<boolean> {
  let names: string[] = [];
  let listed = true;
  try {
    // A link in the folder's place leads to something the app didn't make.
    if (!(await fs.lstat(dir)).isDirectory()) return true;
    names = (await fs.readdir(dir)).filter((name) => MAY_HOLD_SIGN_IN.test(name));
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return true;
    listed = false;
  }
  const wiped = await Promise.all([...new Set([...SIGN_IN_FILES, ...names])].map((name) => wipe(path.join(dir, name))));
  return listed && wiped.every(Boolean);
}

/**
 * The sign-in first, on its own: a program that holds the folder keeps all of it from going. Windows keeps a file a moment
 * longer than the process that had it, so both are tried for some seconds; `fs.rm` would do that again at every level.
 */
async function removeReviewFolder(dir: string): Promise<{ error: unknown; signInLeft: boolean } | undefined> {
  for (let tries = 1; ; tries++) {
    const wiped = await wipeSignIn(dir);
    try {
      await fs.rm(dir, { recursive: true, force: true });
      return undefined;
    } catch (error) {
      if (tries > 10) return { error, signInLeft: !wiped };
    }
    await sleep(100 * tries);
  }
}

const isFolder = (dir: string): boolean => lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** Those an earlier run of the app left behind, whether their review is still listed or not. Asked before any session starts. The app makes no links on the way there, so one is not followed. */
export function leftReviewFolders(sessionsRoot: string): string[] {
  let names: string[];
  try { names = readdirSync(sessionsRoot); } catch { return []; }
  return names.map((name) => path.join(sessionsRoot, name))
    .filter((session) => isFolder(session) && isFolder(sessionTempDir(session)))
    .map((session) => reviewFolder(sessionTempDir(session))).filter((dir) => existsSync(dir));
}

/** `tell` hears of each one that would not go, and whether a sign-in is still in it. */
export async function clearReviewFolders(folders: readonly string[], tell: (message: string, signInLeft: boolean) => void): Promise<void> {
  for (const dir of folders) {
    const failed = await removeReviewFolder(dir);
    if (!failed) continue;
    const { error, signInLeft } = failed;
    const what = signInLeft ? 'A copy of your Pi sign-in, left by a review, could not be deleted' : 'The temporary folder of a review could not be deleted. Your Pi sign-in is not in it any more';
    tell(`${what}: ${dir} (${codeOf(error) ?? errorMessage(error)}). Delete that folder yourself, or restart the app to try again.`, signInLeft);
  }
}
