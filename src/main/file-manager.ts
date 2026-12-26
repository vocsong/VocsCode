import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { win32 } from 'node:path';

/** Prefer the Vocs Win Tools installation. Never search a project's cwd or PATH for an executable. */
export async function tryVocsExplorer(target: string, action: 'open' | 'select'): Promise<boolean> {
  const local = process.env.LOCALAPPDATA;
  if (process.platform !== 'win32' || !local || !/^[A-Za-z]:[\\/]/.test(local)) return false;
  // Vocs Explorer expands %VAR% even in argv. Let Windows handle these names literally instead.
  if (/%[^%]+%/.test(target)) return false;
  const dir = win32.join(local, 'Programs', 'vocs-win-tools');
  try {
    // openPath also handles ordinary documents. Leave their file associations alone.
    if (action === 'open' && !(await stat(target)).isDirectory()) return false;
    const args = action === 'select' ? ['--select', target] : [target];
    const child = spawn(win32.join(dir, 'vocs-explorer.exe'), args, {
      cwd: dir, detached: true, stdio: 'ignore', shell: false
    });
    await once(child, 'spawn');
    child.unref();
    return true;
  } catch {
    // A missing installation and a failed launch both fall back to the same native action.
    return false;
  }
}
