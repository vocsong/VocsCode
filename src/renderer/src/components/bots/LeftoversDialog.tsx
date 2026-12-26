/** Old worktrees and branches in one project: what each still holds, and which of them can go. */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Leftover, LeftoverScan } from '../../../../shared/bots';
import { invoke, invokeErrorMessage } from '../../api';
import { basename, relTime } from '../../format';
import { useBots } from '../../store/bots';
import { askConfirm, Button, Modal, Spinner } from '../ui';
import { RestoreButton } from './BotCards';
import './bots.css';

const many = (n: number, one: string, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;

export function LeftoversDialog({ root, onClose }: { root: string; onClose: () => void }) {
  const [scan, setScan] = useState<LeftoverScan>();
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState<ReadonlyMap<string, string>>(new Map());
  const [busy, setBusy] = useState<'scanning' | 'removing' | null>('scanning');
  const [note, setNote] = useState('');
  const points = useBots((s) => s.restore);

  const load = useCallback(async () => {
    setBusy('scanning');
    try {
      const next = await invoke('bots:scanLeftovers', { root });
      setScan(next);
      // Only what is proven to hold nothing unique starts out ticked.
      setPicked(new Set(next.items.filter((item) => item.safe && !item.blocked && !item.recent).map((item) => item.id)));
      if (next.problem) setNote(next.problem);
    } catch (error) {
      setNote(invokeErrorMessage(error));
    } finally {
      setBusy(null);
    }
  }, [root]);
  useEffect(() => { void load(); }, [load]);

  const items = scan?.items;
  const removed = points.filter((point) => !point.jobId && point.root === scan?.root);
  const groups = useMemo(() => {
    const worktrees = items?.filter((item) => item.kind === 'worktree') ?? [];
    return [
      { title: 'Nothing unique in them', items: worktrees.filter((item) => item.safe) },
      { title: 'Hold work that never landed', items: worktrees.filter((item) => !item.safe) },
      { title: 'Branches that already landed', items: items?.filter((item) => item.kind === 'branch') ?? [] }
    ].filter((group) => group.items.length);
  }, [items]);
  const toggle = (ids: readonly string[], on: boolean) => setPicked((current) => {
    const next = new Set(current);
    for (const id of ids) if (on) next.add(id); else next.delete(id);
    return next;
  });

  const remove = async (anchor: HTMLElement) => {
    if (!scan) return;
    const chosen = scan.items.filter((item) => picked.has(item.id));
    const unique = chosen.filter((item) => !item.safe).length;
    if (!await askConfirm({
      title: `Remove ${many(chosen.length, 'item')}?`, danger: true, confirmLabel: 'Remove', anchor,
      body: unique ? `${many(unique, 'of them holds', 'of them hold')} work that never landed. Its commits and uncommitted files are kept in a restore point for 30 days, and the folder goes to the Recycle Bin.`
        : 'Everything in them already landed. Each one is checked again before it goes, and can be brought back for 30 days if its own commits aren’t in the project.'
    })) return;
    setBusy('removing');
    setNote('');
    try {
      const results = await invoke('bots:removeLeftovers', { scanId: scan.id, ids: chosen.map((item) => item.id) });
      const gone = new Set(results.filter((result) => result.ok).map((result) => result.id));
      setScan({ ...scan, items: scan.items.filter((item) => !gone.has(item.id)) });
      setPicked(new Set());
      setFailed(new Map(results.flatMap((result) => result.ok ? [] : [[result.id, result.detail ?? 'It could not be removed.'] as const])));
      setNote(`Removed ${gone.size}.${results.length > gone.size ? ` ${results.length - gone.size} stayed; the reason is beside each.` : ''}`);
    } catch (error) {
      setNote(invokeErrorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal title={`Leftovers in ${basename(root)}`} width={820} onClose={onClose} footer={<>
      <span className="muted small" role="status">{busy === 'scanning' ? 'Checking what each one holds…' : busy === 'removing' ? 'Removing…' : note || (scan?.inUse ? `${many(scan.inUse, 'worktree')} in use, left out` : '')}</span>
      <span className="spacer" />
      <Button variant="ghost" disabled={!!busy} icon="refresh" onClick={() => void load()}>Scan again</Button>
      <Button variant="primary" disabled={!!busy || !picked.size} onClick={(e) => void remove(e.currentTarget)}>{busy && <Spinner size={12} />}Remove {picked.size || ''}</Button>
    </>}>
      <p className="muted small">Ticked ones hold nothing that isn’t already in the project and weren’t used today. Nothing is removed until you say so.</p>
      {busy === 'scanning' && !scan ? <div className="row gap8 pad"><Spinner /> This can take a minute in a big project.</div>
        : groups.length ? <div className="leftover-list" data-testid="leftovers">{groups.map((group) => {
          const free = group.items.filter((item) => !item.blocked).map((item) => item.id);
          const on = free.filter((id) => picked.has(id)).length;
          return <div key={group.title} role="group" aria-label={group.title}>
            <label className="leftover-group">
              <input type="checkbox" disabled={!!busy || !free.length} checked={on > 0 && on === free.length} ref={(box) => { if (box) box.indeterminate = on > 0 && on < free.length; }} onChange={(e) => toggle(free, e.target.checked)} />
              {group.title} <span className="muted">{group.items.length}</span>
            </label>
            {group.items.map((item) => <Row key={item.id} item={item} checked={picked.has(item.id)} disabled={!!busy} failed={failed.get(item.id)} onChange={(value) => toggle([item.id], value)} />)}
          </div>;
        })}</div> : scan && !scan.problem && <p>Nothing left over. Every worktree belongs to a session or a job.</p>}
      {removed.length > 0 && <details className="leftover-removed">
        <summary>Removed in the last 30 days <span className="muted">{removed.length}</span></summary>
        {removed.map((point) => <div key={point.id} className="row gap8"><span className="leftover-name" title={point.branch}>{point.branch}</span><span className="muted small">{relTime(point.at)}</span><span className="spacer" /><RestoreButton point={point} /></div>)}
      </details>}
    </Modal>
  );
}

function Row({ item, checked, disabled, failed, onChange }: { item: Leftover; checked: boolean; disabled: boolean; failed?: string; onChange: (on: boolean) => void }) {
  const name = item.path ? basename(item.path) : item.branch ?? item.head.slice(0, 8);
  return (
    <label className="leftover" data-testid="leftover" data-safe={item.safe}>
      <input type="checkbox" aria-label={name} disabled={disabled || !!item.blocked} checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="leftover-name" title={item.path ?? item.branch}>{name}</span>
      <span className="muted small">{item.lastCommitAt ? relTime(item.lastCommitAt) : ''}</span>
      <span className="leftover-detail">{failed ?? item.blocked ?? item.detail}{item.recent ? ' · used in the last day' : ''}{item.ignored?.length ? ` · also deletes ${item.ignored.slice(0, 3).join(', ')}` : ''}</span>
    </label>
  );
}
