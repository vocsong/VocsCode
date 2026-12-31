import { useEffect, useState } from 'react';
import type { IpcResponse } from '../../../shared/ipc';
import { invoke } from '../api';
import { Icon } from './ui';

const refreshers = new Set<() => void>();
let timer: number | undefined;
const refreshAll = () => {
  if (document.visibilityState === 'hidden') return;
  for (const refresh of refreshers) refresh();
};

/** One timer and one set of listeners, however many folders are expanded. */
function keepRefreshed(refresh: () => void): () => void {
  if (!refreshers.size) {
    timer = window.setInterval(refreshAll, 10_000);
    window.addEventListener('focus', refreshAll);
    document.addEventListener('visibilitychange', refreshAll);
  }
  refreshers.add(refresh);
  return () => {
    refreshers.delete(refresh);
    if (refreshers.size) return;
    window.clearInterval(timer);
    window.removeEventListener('focus', refreshAll);
    document.removeEventListener('visibilitychange', refreshAll);
  };
}

/** The folder's checkout, independent of any session's isolated worktree. */
export function FolderBranch({ root, expanded = true }: { root: string; expanded?: boolean }) {
  const [head, setHead] = useState<IpcResponse<'git:folderBranch'>>({});

  useEffect(() => {
    if (!expanded) return;
    let disposed = false;
    let pending = false;
    setHead({});
    const refresh = async () => {
      if (pending || document.visibilityState === 'hidden') return;
      pending = true;
      try {
        const next = await invoke('git:folderBranch', { projectRoot: root });
        if (!disposed) setHead(next);
      } catch {
        if (!disposed) setHead({});
      } finally {
        pending = false;
      }
    };
    void refresh();
    const stop = keepRefreshed(() => void refresh());
    return () => {
      disposed = true;
      stop();
    };
  }, [root, expanded]);

  if (!expanded || !head.branch) return null;
  const label = head.detached ? `Detached HEAD (${head.branch})` : head.branch;
  return (
    <span className="project-branch" title={`Current checkout in ${root}: ${label}`}>
      <Icon name="branch" size={11} />
      <span>{label}</span>
    </span>
  );
}
