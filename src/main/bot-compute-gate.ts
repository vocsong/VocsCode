import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { SessionMeta } from '../shared/session-types';

export function computeJob(meta: SessionMeta) {
  const tag = meta.bot;
  return tag?.role === 'job' && tag.jobId.startsWith('compute:') ? tag.jobId.slice(8) : undefined;
}

/** This is a tool allowlist, not a claim that arbitrary child processes are sandboxed.
 * No commands, MCP, desktop, delegated agents, settings files, git metadata or link traversal. */
export const computeTools = ['Read', 'Edit', 'Write'];
export async function computeFile(root: string, tool: string, input: Record<string, unknown>) {
  const file = input.file_path;
  if (!computeTools.includes(tool) || typeof file !== 'string' || !file || file !== file.trim() ||
      /^[~]|^[\\/]{2}|[\x00-\x1f]/.test(file) || file.replace(process.platform === 'win32' ? /^[a-z]:[\\/]/i : /^$/, '').includes(':')) return false;
  const relative = path.relative(root, path.resolve(root, file));
  if (!relative || path.isAbsolute(relative) || file.split(/[\\/]/).includes('..')) return false;
  const parts = relative.split(/[\\/]/);
  if (parts.some(part => !part || part.startsWith('.') || /[. ~]$|~\d|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))) return false;
  let current = root;
  try {
    if (await realpath(root) !== root) return false;
    for (const [i, part] of parts.entries()) {
      current = path.join(current, part);
      const last = i === parts.length - 1;
      const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' && last && tool === 'Write') return undefined;
        throw error;
      });
      if (!stat) return true;
      if (stat.isSymbolicLink() || (last ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) return false;
    }
    return await realpath(current) === current;
  } catch { return false; }
}
