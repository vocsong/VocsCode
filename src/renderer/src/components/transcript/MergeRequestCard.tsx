import { useEffect, useRef, useState } from 'react';
import { githubRepoFromUrl, parseGitHubPullRequestUrl } from '../../../../shared/github-pull-request';
import type { GitMergePreview, MergeCard } from '../../../../shared/types';
import { invoke } from '../../api';
import { useCanInvoke } from '../../capabilities';
import { useStore } from '../../store';
import { Button, Spinner } from '../ui';

/** A nonblocking handoff. Only GitHub supplies the commit text; agent prose is plain text. */
export function MergeRequestCard({ sessionId, itemId, request }: { sessionId: string; itemId: string; request: MergeCard }) {
  const { url, head, base, outcome } = request;
  const link = parseGitHubPullRequestUrl(url);
  const desktop = useCanInvoke('git:mergeCard');
  const session = useStore(s => s.sessions.find(row => row.id === sessionId));
  const review = useStore(s => s.openPullRequestLink);
  const active = desktop && session && !session.archived && session.config.permissionMode !== 'plan' &&
    request.sessionId === sessionId && !outcome && link?.url === url;
  const [preview, setPreview] = useState<GitMergePreview>();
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
      else if (!result.drafts.SQUASH) setError('Squash is unavailable. Review the PR for other options.');
      else if (result.hasHooks) setError('This branch has merge hooks. Review the PR before merging.');
      else if (result.warning) setError(result.warning);
      else setPreview(result);
    }, (err: Error) => { if (live) setError(err.message); });
    return () => { live = false; };
  }, [active, sessionId, url, head, base]);

  const draft = preview?.drafts.SQUASH;
  async function respond(action: 'dismiss' | 'squash') {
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

  const title = outcome === 'merged' ? 'Squashed and merged' : outcome === 'dismissed' ? 'Merge request dismissed' : 'Merge requested';
  return <section className={`approval ${active ? '' : 'decided'}`} aria-label="Pull request handoff" style={{ overflowWrap: 'anywhere' }}>
    <div className="approval-actions">
      <strong>{title}</strong><span className="spacer" />
      {active ? <Button variant="ghost" disabled={busy} onClick={() => review(sessionId, url)}>{githubRepoFromUrl(url)}#{link?.number}</Button> :
        <span className="mono">{githubRepoFromUrl(url)}#{link?.number}</span>}
    </div>
    <div className="approval-heading">
      <span className="approval-desc">{request.source === 'handoff' ? 'Agent handoff' : 'Agent summary'}</span>
      <span>{request.summary}</span>
      <span className="approval-desc">Why you: {request.reason}</span>
    </div>
    <div className="mono small">{preview && <bdi>{preview.branch} · </bdi>}{head.slice(0, 8)} → <strong><bdi>{base}</bdi></strong></div>
    {active && <>
      {draft && <details><summary>Squash commit details</summary><pre className="approval-cmd">{draft.title}{draft.body && `\n\n${draft.body}`}</pre></details>}
      {!preview && !error && <span role="status"><Spinner /> Checking GitHub…</span>}
      {error && <div className="callout warn" role="alert">{error}</div>}
      <div className="approval-actions">
        {draft && <Button variant="primary" disabled={busy} onClick={() => void respond('squash')}>{busy ? 'Working…' : 'Confirm squash and merge'}</Button>}
        <Button disabled={busy} onClick={() => review(sessionId, url)}>Review PR</Button>
        <Button variant="ghost" disabled={busy} onClick={() => void respond('dismiss')}>Dismiss</Button>
      </div>
    </>}
  </section>;
}
