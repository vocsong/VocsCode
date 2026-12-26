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
import { canInvoke, invoke, invokeErrorMessage } from './api';

type Toast = (text: string, kind: 'info' | 'error') => void;

export async function showInFolder(sessionId: string, path: string, toast: Toast): Promise<boolean> {
  try {
    const result = await invoke('app:showInFolder', { sessionId, path });
    if (!result.ok) toast(result.error ?? `Could not show ${path}`, 'error');
    return result.ok;
  } catch (err) {
    toast(invokeErrorMessage(err), 'error');
    return false;
  }
}

/**
 * The last resort for a file outside the session folder: reveal it in the system file manager,
 * nothing read or launched. Desktop sessions preview these through `revealFile` instead and only
 * land here when the read channels are unavailable or the path is not absolute.
 */
export async function showOutsideFile(sessionId: string, root: string, target: string, toast: Toast): Promise<void> {
  if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(target) || !canInvoke('app:showInFolder')) {
    toast(`Cannot open files outside ${root}`, 'error');
    return;
  }
  if (await showInFolder(sessionId, target, toast)) {
    toast(`Showing ${target.split(/[\\/]/).pop()} in its folder: files outside this session cannot be previewed here`, 'info');
  }
}
