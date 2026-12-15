import { useEffect, useState } from 'react';
import { githubRepoFromUrl } from '../../../../shared/github-pull-request';
import type { GitMergeMethod, GitMergePreview, GitPullRequest } from '../../../../shared/types';
import { invoke } from '../../api';
import { Button, Field, Modal, Spinner } from '../ui';

/** The second step of the PR dialog. Keep separate edits for each GitHub-provided draft. */
export function PrMergeDialog({ sessionId, pr, onCancel, onViewExternal, onMerged }: {
  sessionId: string;
  pr: GitPullRequest;
  onCancel: () => void;
  onViewExternal: () => void;
  onMerged: () => void;
}) {
  const [preview, setPreview] = useState<GitMergePreview>();
  const [method, setMethod] = useState<GitMergeMethod>('SQUASH');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const draft = preview?.drafts[method];
  const { url, number } = pr;

  useEffect(() => {
    let live = true;
    setError('');
    void invoke('git:mergePreview', { sessionId, url }).then((result) => {
      if (!live) return;
      if ('error' in result) return setError(result.error);
      setMethod(result.drafts.SQUASH ? 'SQUASH' : 'MERGE');
      setPreview(result);
    }, (e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [sessionId, url, attempt]);

  const edit = (field: 'title' | 'body', value: string) => {
    if (!preview || !draft) return;
    setPreview({ ...preview, drafts: { ...preview.drafts, [method]: { ...draft, [field]: value } } });
  };

  const confirm = async () => {
    if (busy || !preview || !draft?.title.trim()) return;
    setBusy(true);
    setError('');
    try {
      const result = await invoke('git:mergePullRequest', {
        sessionId, url, method, head: preview.head, base: preview.base, title: draft.title.trim(), body: draft.body
      });
      if (result.ok) onMerged();
      else setError(result.output || 'GitHub did not confirm the merge.');
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Merge ${githubRepoFromUrl(url)}#${number}`} width={760} onClose={() => { if (!busy) onCancel(); }} footer={
      <>
        <Button variant="ghost" icon="external" disabled={busy} onClick={onViewExternal}>Open on GitHub</Button>
        <span className="spacer" />
        <Button disabled={busy} onClick={onCancel}>Cancel</Button>
        {draft && (
          <Button variant="primary" disabled={busy || !draft.title.trim()} onClick={() => void confirm()}>
            {busy ? 'Merging…' : method === 'SQUASH' ? 'Confirm squash and merge' : 'Confirm merge'}
          </Button>
        )}
        {!preview && error && <Button onClick={() => setAttempt(attempt + 1)}>Retry</Button>}
      </>
    }>
      {!preview && !error && <div role="status"><Spinner /> Checking merge options on GitHub…</div>}
      {preview && draft && (
        <>
          <div className="pr-dialog-meta">
            <span className="mono">{preview.branch} @ {preview.head.slice(0, 8)} → <strong>{preview.base}</strong></span>
          </div>
          {preview.warning && <div className="callout warn">{preview.warning}</div>}
          <Field label="Merge method">
            <select disabled={busy} value={method} onChange={(e) => setMethod(e.target.value as GitMergeMethod)}>
              {preview.drafts.SQUASH && <option value="SQUASH">Squash and merge</option>}
              {preview.drafts.MERGE && <option value="MERGE">Create a merge commit</option>}
            </select>
          </Field>
          <Field label="Commit title">
            <input disabled={busy} value={draft.title} maxLength={1024} onChange={(e) => edit('title', e.target.value)} />
          </Field>
          <Field label="Commit message">
            <textarea disabled={busy} rows={8} value={draft.body} maxLength={65536} onChange={(e) => edit('body', e.target.value)} />
          </Field>
        </>
      )}
      {error && <div className="callout warn" role="alert">{error}</div>}
    </Modal>
  );
}
