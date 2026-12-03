/**
 * Where a file named in a session is read from, and what happens to one outside it. Shared by the
 * store's `revealFile` (which selects the editor drawer, the Files tab or the system file manager)
 * and the drawer itself (which reads and shows the file).
 *
 * A file outside the session folder is never written. On desktop an absolute path opens in the
 * drawer read-only through `fs:readExternal` / `fs:readImageExternal` (local, bounded, refusing
 * network and device forms), an HTML page opens in the browser, and a transport without those
 * channels falls back to showing the file in the system file manager.
 */
import { canInvoke, invoke, invokeErrorMessage, isMac, platform } from './api';

/** What `app:showInFolder` opens, named the way the platform names it. Read on use, not at import:
 *  the store imports this module, and many tests stub `api` without the platform fields. */
export function fileManagerName(): string {
  return isMac ? 'Finder' : platform === 'win32' ? 'File Explorer' : 'the file manager';
}

/**
 * The last resort for a file outside the session folder: reveal it in the system file manager,
 * nothing read or launched. Desktop sessions preview these through `revealFile` instead and only
 * land here when the read channels are unavailable or the path is not absolute.
 */
export async function showOutsideFile(sessionId: string, root: string, target: string, toast: (text: string, kind: 'info' | 'error') => void): Promise<void> {
  if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(target) || !canInvoke('app:showInFolder')) {
    toast(`Cannot open files outside ${root}`, 'error');
    return;
  }
  try {
    const r = await invoke('app:showInFolder', { sessionId, path: target });
    if (!r.ok) toast(r.error ?? `Could not show ${target}`, 'error');
    else toast(`Showing ${target.split(/[\\/]/).pop()} in ${fileManagerName()}: files outside this session cannot be previewed here`, 'info');
  } catch (err) {
    toast(invokeErrorMessage(err), 'error');
  }
}
