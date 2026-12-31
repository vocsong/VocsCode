/** Leaf transcript cards for tool calls, and plan checklists. */
import { useEffect, useState } from 'react';
import type { FileChange, TranscriptItem } from '../../../../shared/types';
import { canInvoke, invoke } from '../../api';
import { fmtDuration } from '../../format';
import { useStore } from '../../store';
import { DiffView } from '../DiffView';
import { Badge, Icon, Spinner } from '../ui';
import type { ToolItem } from './grouping';
import { Stamp } from './shared';

const HINT_ICON: Record<string, string> = { execute: 'terminal', edit: 'edit', read: 'file', search: 'search', fetch: 'external', think: 'brain', mcp: 'bolt', agent: 'fork', other: 'bolt' };

function fmtBlobSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function toolStatus(item: ToolItem): string {
  if (item.exitCode !== undefined && item.exitCode !== null && (item.status === 'done' || item.status === 'error')) return `exit ${item.exitCode}`;
  return item.status === 'done' ? 'done' : item.status;
}

/** Lines added and removed across a tool call's diffs; null when it carried none. */
function diffStat(changes: FileChange[] | undefined): { add: number; del: number } | null {
  const diffs = changes?.filter((c) => c.diff) ?? [];
  if (!diffs.length) return null;
  let add = 0;
  let del = 0;
  for (const c of diffs) {
    for (const line of c.diff!.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) add++;
      else if (line.startsWith('-') && !line.startsWith('---')) del++;
    }
  }
  return { add, del };
}

/** A plan as a checklist: done steps stay readable (no strike-through), the live one is marked. */
export function PlanCard({ item }: { item: Extract<TranscriptItem, { kind: 'plan' }> }) {
  const done = item.entries.filter((e) => e.status === 'completed').length;
  const total = item.entries.length;
  return (
    <div className="plan-card">
      <div className="plan-title">
        <Icon name="list" size={13} /> Plan
        {total > 0 && <span className="plan-progress">{done} of {total} done</span>}
        {total > 0 && (
          <span className="plan-bar" aria-hidden>
            <span style={{ width: `${Math.round((done / total) * 100)}%` }} />
          </span>
        )}
        <Stamp ts={item.ts} className="plan-time" />
      </div>
      <ul>
        {item.entries.map((e, i) => (
          <li key={i} className={`plan-${e.status}`}>
            <span className="plan-check" aria-label={e.status.replace('_', ' ')}>
              {e.status === 'completed' ? <Icon name="check" size={11} /> : e.status === 'in_progress' ? <span className="plan-live" /> : null}
            </span>
            <span className="plan-text">{e.content}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ToolCard({ item, sessionId, dataItemId }: { item: ToolItem; sessionId: string; dataItemId?: string }) {
  const [open, setOpen] = useState(false);
  const [hydratedBlob, setHydratedBlob] = useState<{ hash: string; content: string } | null>(null);
  const [blobLoading, setBlobLoading] = useState(false);
  const [blobError, setBlobError] = useState<string | null>(null);
  const [copiedBlob, setCopiedBlob] = useState(false);
  const revealSubagentRun = useStore((s) => s.revealSubagentRun);
  const command = item.hint === 'execute';
  const running = item.status === 'running';
  const failed = item.status === 'error' || item.status === 'declined';
  const blob = item.outputBlob;
  const hasHydratedBlob = !!blob && hydratedBlob?.hash === blob.hash;
  const displayOutput = hasHydratedBlob ? hydratedBlob.content : item.output;
  const hasBody = !!displayOutput || !!blob || !!(item.changes && item.changes.length) || item.input !== undefined;
  const statusTone = running ? 'blue' : item.status === 'error' ? 'red' : item.status === 'declined' ? 'amber' : 'green';
  // A running command streams its output into view; every other body waits for a click.
  const showBody = open || (running && command && !!displayOutput);
  const commandText = item.summary ?? (typeof item.input === 'string' ? item.input : '');
  const stat = diffStat(item.changes);

  const loadFullBlob = async (): Promise<string | null> => {
    if (!blob) return displayOutput ?? null;
    if (hydratedBlob?.hash === blob.hash) return hydratedBlob.content;
    if (!canInvoke('sessions:readToolOutputBlob')) return item.output ?? null;
    setBlobLoading(true);
    setBlobError(null);
    try {
      const res = await invoke('sessions:readToolOutputBlob', { sessionId, hash: blob.hash });
      if (res.content !== null) {
        setHydratedBlob({ hash: blob.hash, content: res.content });
        return res.content;
      }
      setBlobError('Full output is no longer available on disk.');
      return null;
    } catch {
      setBlobError('Could not load full output.');
      return null;
    } finally {
      setBlobLoading(false);
    }
  };

  useEffect(() => {
    if (!open || !blob || hydratedBlob?.hash === blob.hash || !canInvoke('sessions:readToolOutputBlob')) return;
    let active = true;
    setBlobLoading(true);
    setBlobError(null);
    void invoke('sessions:readToolOutputBlob', { sessionId, hash: blob.hash })
      .then((res) => {
        if (!active) return;
        if (res.content !== null) setHydratedBlob({ hash: blob.hash, content: res.content });
        else setBlobError('Full output is no longer available on disk.');
      })
      .catch(() => {
        if (active) setBlobError('Could not load full output.');
      })
      .finally(() => {
        if (active) setBlobLoading(false);
      });
    return () => { active = false; };
  }, [open, blob?.hash, sessionId, hydratedBlob?.hash]);

  const copyFullOutput = async () => {
    const content = await loadFullBlob();
    if (content === null) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopiedBlob(true);
      setTimeout(() => setCopiedBlob(false), 1500);
    } catch {
      setBlobError('Could not copy to clipboard.');
    }
  };

  const blobBar = open && blob ? (
    <div className="tool-blob-bar" data-testid="tool-blob-bar">
      <span>
        {blobLoading
          ? `Loading full output (${fmtBlobSize(blob.bytes)})…`
          : blobError
            ? blobError
            : hasHydratedBlob
              ? `Full output loaded (${fmtBlobSize(blob.bytes)})`
              : `Truncated preview (${fmtBlobSize(blob.bytes)} total)`}
      </span>
      <span className="tool-blob-actions">
        {!hasHydratedBlob && !blobLoading && (
          <button type="button" className="tool-blob-btn" onClick={() => void loadFullBlob()}>
            Load full output
          </button>
        )}
        <button type="button" className="tool-blob-btn" onClick={() => void copyFullOutput()}>
          {copiedBlob ? 'Copied' : 'Copy full output'}
        </button>
      </span>
    </div>
  ) : null;

  return (
    <div data-item-id={dataItemId} className={`tool-card tool-${item.status} ${command ? 'tool-command' : ''} ${item.parentId ? 'tool-nested' : ''}`}>
      <button type="button" className="tool-head" onClick={() => hasBody && setOpen((o) => !o)}>
        <span className="tool-glyph"><Icon name={HINT_ICON[item.hint ?? 'other']} size={13} className="tool-icon" /></span>
        <span className="tool-name">{command ? (running ? 'Running' : 'Ran') : item.title ?? item.name}</span>
        {item.summary && <span className="tool-summary mono" title={item.summary}>{item.summary}</span>}
        <span className="spacer" />
        {stat ? (
          <span className="tool-changes diff-stat"><span className="add">+{stat.add}</span> <span className="del">−{stat.del}</span></span>
        ) : item.changes?.length ? <span className="tool-changes">{item.changes.length} file{item.changes.length === 1 ? '' : 's'}</span> : null}
        {/* Success is the expected outcome, so only a failure, a refusal or live work earns a badge. */}
        {running ? <Spinner size={12} /> : failed ? <Badge tone={statusTone}>{toolStatus(item)}</Badge> : null}
        {!command && item.durationMs ? <span className="muted small">{fmtDuration(item.durationMs)}</span> : null}
        {item.runId ? (
          <span
            className="chip"
            role="button"
            tabIndex={0}
            title="Open this run in the Subagents panel"
            onClick={(e) => {
              e.stopPropagation();
              revealSubagentRun(sessionId, item.runId!);
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return;
              e.preventDefault();
              e.stopPropagation();
              revealSubagentRun(sessionId, item.runId!);
            }}
          >
            open run
          </span>
        ) : null}
        <Stamp ts={item.ts} className="tool-time" detail={item.durationMs ? `took ${fmtDuration(item.durationMs)}` : undefined} />
        {/* Held in place without a body too, so the times line up in one column down the steps. */}
        <Icon name={open ? 'chevron' : 'chevronRight'} size={12} className={hasBody ? undefined : 'tool-chevron-none'} />
      </button>
      {showBody && (
        <div className="tool-body">
          {command ? (
            <div className="shell-card">
              <div className="shell-bar">Shell</div>
              {commandText ? <pre className="shell-cmd mono"><span className="shell-prompt">$ </span>{commandText}</pre> : null}
              {displayOutput && <pre className="tool-output mono">{displayOutput.length > 12_000 && !open ? displayOutput.slice(-12_000) : displayOutput}</pre>}
              {blobBar}
              {open && (
                <div className={`shell-foot ${failed ? 'shell-foot-failed' : ''}`}>
                  <Icon name={failed ? 'alert' : 'check'} size={12} /> {toolStatus(item)}{item.durationMs ? ` · ${fmtDuration(item.durationMs)}` : ''}
                </div>
              )}
            </div>
          ) : (
            <>
              {open && item.input !== undefined && (
                <pre className="tool-input mono">{typeof item.input === 'string' ? item.input : JSON.stringify(item.input, null, 2).slice(0, 4000)}</pre>
              )}
              {item.changes?.some((c) => c.diff) && <DiffView diff={item.changes.filter((c) => c.diff).map((c) => c.diff!).join('\n')} compact />}
              {displayOutput && <pre className="tool-output mono">{displayOutput.length > 12_000 && !open ? displayOutput.slice(-12_000) : displayOutput}</pre>}
              {blobBar}
            </>
          )}
        </div>
      )}
    </div>
  );
}
