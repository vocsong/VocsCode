/** The folder that holds a reviewer's copy of a sign-in: only this user can open it, and it never outlives the review by more than the app's next start. */
import { existsSync, promises as fs, readdirSync } from 'node:fs';
import path from 'node:path';
import { runCapture } from '../runtime';
import { sessionTempDir } from '../session-env';
import { errorMessage } from '../util/async';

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

/** Windows keeps a file a moment longer than the process that had it. Throws if it is still there after that. */
export const removeReviewFolder = (dir: string): Promise<void> => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

/** Those an earlier run of the app left behind, whether their review is still listed or not. Asked before any session starts. */
export function leftReviewFolders(sessionsRoot: string): string[] {
  let names: string[];
  try { names = readdirSync(sessionsRoot); } catch { return []; }
  return names.map((name) => reviewFolder(sessionTempDir(path.join(sessionsRoot, name)))).filter((dir) => existsSync(dir));
}

/** `tell` hears of each one that would not go, since a sign-in is still in it. */
export async function clearReviewFolders(folders: readonly string[], tell: (message: string) => void): Promise<void> {
  for (const dir of folders) await removeReviewFolder(dir).catch((error: unknown) => { tell(`A copy of your Pi sign-in, left by a review, could not be deleted: ${dir} (${(error as NodeJS.ErrnoException).code ?? errorMessage(error)}). Delete that folder yourself, or restart the app to try again.`); });
}
