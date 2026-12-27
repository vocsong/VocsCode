/**
 * Files as they are on disk. Electron's own `fs` takes an `.asar` file for a folder, and once it has
 * looked at one it keeps that file open until the app quits: nothing can delete it, or move the
 * folder it is in, any more. Use this for anything in a folder of the user's, such as a project or a
 * worktree. The app's own resources are inside `app.asar` once it is packaged, so those need
 * `node:fs`. `process.noAsar` is no way out: it would hide those resources from the whole process.
 */
import * as nodeFs from 'node:fs';

export const disk = process.versions.electron ? process.getBuiltinModule('original-fs') as typeof nodeFs : nodeFs;
export const diskFs = disk.promises;

/** Whether something is there. A link counts by what it points at. */
export async function onDisk(target: string): Promise<boolean> {
  return diskFs.access(target).then(() => true, () => false);
}
