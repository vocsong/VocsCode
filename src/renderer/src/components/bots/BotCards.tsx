/** Live cards for a bot's jobs and suggestions, drawn from current state wherever they appear. */
import { useState } from 'react';
import { background, lastActivity } from '../../../../shared/bot-activity';
import { isPaused, jobDetail, jobPhase, jobStatus, mergesItself, type BotJob, type BotJobStatus, type BotRestorePoint } from '../../../../shared/bots';
import { invoke, invokeErrorMessage } from '../../api';
import { basename, relTime } from '../../format';
import { toastError, useStore } from '../../store';
import { openJobPullRequest, sessionsOf, useBots, type OpenJob } from '../../store/bots';
import { askConfirm, Button, Icon, Spinner } from '../ui';
import { LimitButtons, type LimitAction } from './BotLimit';
import { useMinutes } from './minutes';
import './bots.css';

export const JOB_LABELS: Record<BotJobStatus, string> = {
  queued: 'Queued', working: 'Working', background: 'In background', paused: 'Paused', deciding: 'With the bot', idle: 'Waits for you', review: 'In review', 'needs-you': 'Needs you', cleaning: 'Cleaning up', done: 'Done', dropped: 'Dropped'
};

/** The one short state of a job in a list, the same in the sidebar and above the composer. */
export const jobWord = ({ job, status, sessions }: OpenJob): string => jobPhase(job, status, sessions) ?? JOB_LABELS[status];

const MARKS = { 'needs-you': 'alert', queued: 'clock', paused: 'pause', review: 'pr', done: 'check', dropped: 'x', background: 'activity', deciding: 'robot', idle: 'clock', cleaning: 'activity' } as const;

/** Its mark there. */
export const JobMark = ({ status }: { status: BotJobStatus }) => (status === 'working' ? <Spinner size={12} /> : <Icon name={MARKS[status]} size={12} />);

export function JobCard({ job }: { job: BotJob }) {
  useMinutes(!job.ended);
  const sessions = sessionsOf(job, useStore((s) => s.sessions));
  const status = jobStatus(job, sessions);
  return (
    <article className="bot-card" data-testid="bot-job" data-job-id={job.id} data-status={status} aria-label={`Job: ${job.title}`}>
      <div className="bot-card-head">
        <span className="bot-card-title" title={job.title}>{job.title}</span>
        <span className="bot-pill" data-status={status}>{status === 'needs-you' ? JOB_LABELS[status] : jobWord({ job, status, sessions })}</span>
      </div>
      <JobCardBody job={job} />
    </article>
  );
}

/** What a job's card says and offers under its title, on the card and in the strip above the composer. */
export function JobCardBody({ job }: { job: BotJob }) {
  useMinutes(!job.ended);
  const sessions = useStore((s) => s.sessions);
  const points = useBots((s) => s.restore);
  const bot = useBots((s) => s.bots.find((entry) => entry.id === job.botId));
  const merges = !!bot && mergesItself(job, bot);
  // Saved before anything goes, but there is nothing to bring back until it has gone.
  const kept = job.cleanup?.state === 'done' ? points.filter((point) => point.jobId === job.id && !point.landed) : [];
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
  const run = (action: 'stop' | 'drop' | 'clean' | 'start' | 'merge' | 'ask' | LimitAction) => act(async () => (await invoke('bots:job', { id: job.id, action })).message);
  const drop = async (anchor: HTMLElement) => {
    if (!await askConfirm({
      title: `Drop “${job.title}”?`, anchor, danger: true, confirmLabel: 'Drop job',
      body: job.plain ? 'Its sessions stop. What it already changed in the folder stays as it is.'
        : 'Its sessions stop and its worktree and branch are removed. Anything unfinished, including uncommitted files, is kept in a restore point for 30 days.'
    })) return;
    await run('drop');
  };
  const pr = job.pr;
  const last = lastActivity(job);
  return (
    <>
      <div className="bot-card-detail">{basename(job.projectRoot)} · {status === 'working' ? `Started ${relTime(job.createdAt)}${job.pr ? ` · PR ${job.pr.number}` : ''}${merges ? ' · merges when ready' : ''}${last && ` · ${last}`}` : jobDetail(job, status, own, merges)}</div>
      <div className="bot-card-actions">
        {first && <Button size="sm" onClick={() => void useStore.getState().setActive(first.id).catch(toastError)}>Open session</Button>}
        {pr && first && <Button size="sm" variant="ghost" icon="pr" onClick={() => void openJobPullRequest(pr.url).catch(toastError)}>PR {pr.number}</Button>}
        {(status === 'working' || status === 'background' || isPaused(job) && background(own).length > 0) && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run('stop')}>Stop</Button>}
        {job.limit && !job.attention && status !== 'working' && !own.some((session) => session.status === 'awaiting') && <LimitButtons limit={job.limit} busy={busy} starts={!job.paused} run={(action) => void run(action)} />}
        {!job.ended && !job.plain && !job.mergeRequest?.cardId && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(merges ? 'ask' : 'merge')}
          title={merges ? 'Shows you a card to decide on instead' : 'Merges without asking you, once the bot calls it ready and its checks pass'}>{merges ? 'Ask me first' : 'Merge when ready'}</Button>}
        {!job.ended && job.attention?.kind === 'start' && <Button size="sm" disabled={busy} onClick={() => void run('start')}>Try again</Button>}
        {job.cleanup?.state === 'blocked' && <Button size="sm" disabled={busy} onClick={() => void run('clean')}>Clean up again</Button>}
        {(!job.ended || job.cleanup?.state === 'blocked') && <Button size="sm" variant="ghost" disabled={busy} onClick={(e) => void drop(e.currentTarget)}>Drop</Button>}
        {kept.map((point) => <RestoreButton key={point.id} point={point} named={kept.length > 1} />)}
      </div>
    </>
  );
}

/** Brings back something that was cleaned up, as a branch. */
export function RestoreButton({ point, named }: { point: BotRestorePoint; named?: boolean }) {
  const [busy, setBusy] = useState(false);
  const restore = async () => {
    setBusy(true);
    try {
      const { branch } = await invoke('bots:restore', { id: point.id });
      useStore.getState().toast(`Back as ${branch}`, 'success');
    } catch (error) { toastError(error); } finally { setBusy(false); }
  };
  return <Button size="sm" variant="ghost" icon="restore" disabled={busy} title={`${point.branch}, kept until ${new Date(point.expiresAt).toLocaleDateString()}`} onClick={() => void restore()}>{named ? `Restore ${point.branch}` : 'Restore branch'}</Button>;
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
