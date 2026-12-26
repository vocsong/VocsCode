/** Live cards for a bot's jobs and suggestions, drawn from current state wherever they appear. */
import { useState } from 'react';
import { jobDetail, jobStatus, type BotJob, type BotJobStatus } from '../../../../shared/bots';
import { invoke, invokeErrorMessage } from '../../api';
import { basename, relTime } from '../../format';
import { toastError, useStore } from '../../store';
import { openJobPullRequest, sessionsOf, useBots } from '../../store/bots';
import { askConfirm, Button } from '../ui';
import './bots.css';

const LABELS: Record<BotJobStatus, string> = {
  queued: 'Queued', working: 'Working', deciding: 'With the bot', review: 'In review', 'needs-you': 'Needs you', cleaning: 'Cleaning up', done: 'Done', dropped: 'Dropped'
};

export function JobCard({ job }: { job: BotJob }) {
  const sessions = useStore((s) => s.sessions);
  const restore = useBots((s) => s.restore.find((point) => point.id === job.cleanup?.restoreId));
  const [busy, setBusy] = useState(false);
  const own = sessionsOf(job, sessions);
  const status = jobStatus(job, own);
  const first = own[0];
  const act = async (work: () => Promise<string | undefined>) => {
    setBusy(true);
    try {
      const said = await work();
      if (said) useStore.getState().toast(said, 'success');
    } catch (error) {
      useStore.getState().toast(invokeErrorMessage(error), 'error');
    } finally {
      setBusy(false);
    }
  };
  const run = (action: 'stop' | 'drop' | 'clean' | 'start') => act(async () => (await invoke('bots:job', { id: job.id, action })).message);
  const drop = async (anchor: HTMLElement) => {
    if (!await askConfirm({
      title: `Drop “${job.title}”?`, anchor, danger: true, confirmLabel: 'Drop job',
      body: 'Its sessions stop and its worktree and branch are removed. Anything unfinished, including uncommitted files, is kept in a restore point for 30 days.'
    })) return;
    await run('drop');
  };
  const pr = job.pr;
  return (
    <article className="bot-card" data-testid="bot-job" data-job-id={job.id} data-status={status} aria-label={`Job: ${job.title}`}>
      <div className="bot-card-head">
        <span className="bot-card-title" title={job.title}>{job.title}</span>
        <span className="bot-pill" data-status={status}>{LABELS[status]}</span>
      </div>
      <div className="bot-card-detail">{basename(job.projectRoot)} · {status === 'working' ? `Started ${relTime(job.createdAt)}${job.pr ? ` · PR ${job.pr.number}` : ''}` : jobDetail(job, status, own)}</div>
      <div className="bot-card-actions">
        {first && <Button size="sm" onClick={() => void useStore.getState().setActive(first.id).catch(toastError)}>Open session</Button>}
        {pr && first && <Button size="sm" variant="ghost" icon="pr" onClick={() => void openJobPullRequest(pr.url).catch(toastError)}>PR {pr.number}</Button>}
        {status === 'working' && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run('stop')}>Stop</Button>}
        {!job.ended && job.attention?.kind === 'start' && <Button size="sm" disabled={busy} onClick={() => void run('start')}>Try again</Button>}
        {job.cleanup?.state === 'blocked' && <Button size="sm" disabled={busy} onClick={() => void run('clean')}>Clean up again</Button>}
        {(!job.ended || job.cleanup?.state === 'blocked') && <Button size="sm" variant="ghost" disabled={busy} onClick={(e) => void drop(e.currentTarget)}>Drop</Button>}
        {restore && <Button size="sm" variant="ghost" icon="restore" disabled={busy} title={`Kept until ${new Date(restore.expiresAt).toLocaleDateString()}`} onClick={() => void act(async () => `Back as ${(await invoke('bots:restore', { id: restore.id })).branch}`)}>Restore branch</Button>}
      </div>
    </article>
  );
}

/** A job named by a card in the conversation; a job deleted since leaves the words it was posted with. */
export function JobCardById({ id, text }: { id: string; text: string }) {
  const job = useBots((s) => s.jobs.find((entry) => entry.id === id));
  return job ? <JobCard job={job} /> : <div className="info-line info-info"><span>{text}</span></div>;
}

export function SuggestionCard({ id, text }: { id: string; text: string }) {
  const suggestion = useBots((s) => s.suggestions.find((entry) => entry.id === id));
  const [busy, setBusy] = useState(false);
  if (!suggestion) return <div className="info-line info-info"><span>{text}</span></div>;
  const answer = async (reply: 'started' | 'later' | 'never') => {
    setBusy(true);
    try { await invoke('bots:suggestion', { id, answer: reply }); } catch (error) { toastError(error); } finally { setBusy(false); }
  };
  const settled = { started: 'Started', later: 'Not now', never: 'Won’t be suggested again' };
  return (
    <article className="bot-card" data-testid="bot-suggestion" aria-label={`Suggestion: ${suggestion.title}`}>
      <div className="bot-card-head">
        <span className="bot-card-title" title={suggestion.title}>{suggestion.title}</span>
        <span className="bot-pill">{suggestion.state === 'open' ? 'Suggestion' : settled[suggestion.state]}</span>
      </div>
      <div className="bot-card-detail">{suggestion.reason}</div>
      {suggestion.state === 'open' && <div className="bot-card-actions">
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void answer('started')}>Start</Button>
        <Button size="sm" disabled={busy} onClick={() => void answer('later')}>Not now</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void answer('never')}>Don’t suggest this</Button>
      </div>}
    </article>
  );
}
