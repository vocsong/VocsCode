import { useEffect, useRef, useState } from 'react';
import { githubRepoFromUrl, parseGitHubPullRequestUrl } from '../../../../shared/github-pull-request';
import type { GitMergeMethod, GitMergePreview, MergeCard } from '../../../../shared/types';
import { invoke } from '../../api';
import { useCanInvoke } from '../../capabilities';
import { toastError, useStore } from '../../store';
import { openJobPullRequest, useWaitsAbove } from '../../store/bots';
import { Button, Spinner } from '../ui';

/** A nonblocking handoff. Only GitHub supplies the commit text; agent prose is plain text. */
export function MergeRequestCard({ sessionId, itemId, request, inTranscript = false }: { sessionId: string; itemId: string; request: MergeCard; inTranscript?: boolean }) {
  const { url, head, base, outcome } = request;
  const link = parseGitHubPullRequestUrl(url);
  const desktop = useCanInvoke('git:mergeCard');
  const session = useStore(s => s.sessions.find(row => row.id === sessionId));
  const openHere = useStore(s => s.openPullRequestLink);
  const review = () => { if (session?.bot?.role === 'chat') void openJobPullRequest(url).catch(toastError); else openHere(sessionId, url); };
  // A bot's open merge has its buttons above the message box, and nowhere twice.
  const above = useWaitsAbove(session, itemId) && inTranscript;
  const active = !above && desktop && session && !session.archived && session.config.permissionMode !== 'plan' &&
    request.sessionId === sessionId && !outcome && link?.url === url;
  const [preview, setPreview] = useState<GitMergePreview>();
  const [method, setMethod] = useState<GitMergeMethod>('SQUASH');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  useEffect(() => {
    if (!active) return;
    let live = true;
    setError('');
    setPreview(undefined);
    void invoke('git:mergePreview', { sessionId, url }).then(result => {
      if (!live) return;
      if ('error' in result) setError(result.error);
      else if (result.head !== head || result.base !== base) setError('The PR changed. Review the latest version.');
      else if (result.hasHooks) setError('This branch has merge hooks. Review the PR before merging.');
      else if (result.warning) setError(result.warning);
      else {
        const preferred = request.method && result.drafts[request.method] ? request.method : undefined;
        const available = preferred ?? (result.drafts.SQUASH ? 'SQUASH' : result.drafts.MERGE ? 'MERGE' : undefined);
        if (!available) setError('Neither squash nor merge commits are available. Review the PR for other options.');
        else { setMethod(available); setPreview(result); }
      }
    }, (err: Error) => { if (live) setError(err.message); });
    return () => { live = false; };
  }, [active, sessionId, url, head, base, request.method]);

  const draft = preview?.drafts[method];
  async function respond(action: 'dismiss' | 'squash' | 'merge') {
    if (!active || submitting.current) return;
    const input = action === 'dismiss' ? { sessionId, itemId, action } : draft && { sessionId, itemId, action, url, head, base, ...draft };
    if (!input) return;
    submitting.current = true;
    setBusy(true);
    try {
      const result = await invoke('git:mergeCard', input);
      if (!result.ok) throw new Error(result.output || 'GitHub did not confirm this merge.');
      // Remain locked until the host's durable item update arrives.
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPreview(undefined);
      submitting.current = false;
      setBusy(false);
    }
  }

  const title = outcome === 'merged' ? (request.method === 'MERGE' ? 'Merged with a merge commit' : 'Squashed and merged') : outcome === 'dismissed' ? 'Merge request dismissed' : 'Merge requested';
  return <section className={`approval ${active ? '' : 'decided'}`} aria-label="Pull request handoff" style={{ overflowWrap: 'anywhere' }}>
    <div className="approval-actions">
      <strong>{title}</strong><span className="spacer" />
      {active ? <Button variant="ghost" disabled={busy} onClick={review}>{githubRepoFromUrl(url)}#{link?.number}</Button> :
        <span className="mono">{githubRepoFromUrl(url)}#{link?.number}</span>}
    </div>
    <div className="approval-heading">
      <span className="approval-desc">{request.source === 'handoff' ? 'Agent handoff' : 'Agent summary'}</span>
      <span>{request.summary}</span>
      <span className="approval-desc">Why you: {request.reason}</span>
    </div>
    <div className="mono small">{preview && <bdi>{preview.branch} · </bdi>}{head.slice(0, 8)} → <strong><bdi>{base}</bdi></strong></div>
    {above && !outcome && <span className="approval-desc">Decide on it above the message box.</span>}
    {active && <>
      {preview?.drafts.SQUASH && preview.drafts.MERGE && (
        <label className="field field-inline" style={{ margin: 0, flex: 'none' }}>
          <span className="field-label">Merge method</span>
          <select disabled={busy} value={method} onChange={(e) => setMethod(e.target.value as GitMergeMethod)}>
            <option value="SQUASH">Squash and merge</option>
            <option value="MERGE">Create a merge commit</option>
          </select>
        </label>
      )}
      {draft && <details><summary>{method === 'SQUASH' ? 'Squash commit details' : 'Merge commit details'}</summary><pre className="approval-cmd">{draft.title}{draft.body && `\n\n${draft.body}`}</pre></details>}
      {!preview && !error && <span role="status"><Spinner /> Checking GitHub…</span>}
      {error && <div className="callout warn" role="alert">{error}</div>}
      <div className="approval-actions">
        {draft && <Button variant="primary" disabled={busy} onClick={() => void respond(method === 'SQUASH' ? 'squash' : 'merge')}>{busy ? 'Working…' : method === 'SQUASH' ? 'Confirm squash and merge' : 'Confirm merge'}</Button>}
        <Button disabled={busy} onClick={review}>Review PR</Button>
        <Button variant="ghost" disabled={busy} onClick={() => void respond('dismiss')}>Dismiss</Button>
      </div>
    </>}
  </section>;
}
