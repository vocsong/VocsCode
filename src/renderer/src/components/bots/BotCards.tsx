/** Live cards for a bot's jobs and suggestions, drawn from current state wherever they appear. */
import { useState } from 'react';
import { background, lastActivity } from '../../../../shared/bot-activity';
import { isPaused, jobDetail, jobPhase, jobStatus, mergesItself, type BotHeld, type BotJob, type BotJobStatus, type BotJobWork, type BotRestorePoint } from '../../../../shared/bots';
import { invoke, invokeErrorMessage } from '../../api';
import { basename, relTime } from '../../format';
import { toastError, useStore } from '../../store';
import { openJobPullRequest, sessionsOf, useBots, type OpenJob } from '../../store/bots';
import { askConfirm, Button, Icon, Spinner } from '../ui';
import { LimitButtons, type LimitAction } from './BotLimit';
import { useMinutes } from './minutes';
import './bots.css';

export const JOB_LABELS: Record<BotJobStatus, string> = {
  queued: 'Queued', working: 'Working', background: 'In background', paused: 'Paused', deciding: 'With the bot', idle: 'Waits for you', review: 'In review', 'needs-you': 'Needs you', cleaning: 'Cleaning up', kept: 'Work kept', done: 'Done', dropped: 'Dropped'
};

/** The one short state of a job in a list, the same in the sidebar and above the composer. */
export const jobWord = ({ job, status, sessions }: OpenJob): string => jobPhase(job, status, sessions) ?? JOB_LABELS[status];

const MARKS = { 'needs-you': 'alert', queued: 'clock', paused: 'pause', review: 'pr', done: 'check', dropped: 'x', background: 'activity', deciding: 'robot', idle: 'clock', cleaning: 'activity', kept: 'archive' } as const;

/** Its mark there. */
export const JobMark = ({ status }: { status: BotJobStatus }) => (status === 'working' ? <Spinner size={12} /> : <Icon name={MARKS[status]} size={12} />);

const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Nothing is left out: whoever removes this has to know what goes, and what comes back. */
function RemovedWork({ work: { folders, branches, commits, files } }: { work: BotJobWork }) {
  return (
    <div className="bot-removes" data-testid="bot-removes">
      <p>This deletes:</p>
      <ul>
        {folders.map((folder) => <li key={folder}>the folder <span className="mono">{folder}</span></li>)}
        {branches.map((branch) => <li key={branch}>the branch <span className="mono">{branch}</span></li>)}
        {commits > 0 && <li>{many(commits, 'commit')} that {commits === 1 ? 'is' : 'are'} not merged</li>}
        {files.length > 0 && <li>{many(files.length, 'uncommitted file')}: {files.slice(0, 12).join(', ')}{files.length > 12 ? ` and ${files.length - 12} more` : ''}</li>}
      </ul>
      <p>A restore point keeps the commits and uncommitted files for 30 days, and this card can bring them back. Files that Git ignores, such as build output, are not in it.</p>
    </div>
  );
}

/** What can be done about work an ended job still holds. Trying to clean up again is only offered where something can have changed. */
const HELD_ACTIONS: Record<BotHeld, readonly ('keep' | 'remove' | 'clean')[]> = {
  commits: ['keep', 'remove'], files: ['keep', 'remove'], large: ['keep', 'clean'], repo: ['keep', 'clean'],
  unfinished: ['clean'], shared: ['clean'], branch: ['clean'], open: ['clean'], locked: ['clean'], nested: ['clean'], submodules: ['clean'], git: ['keep', 'clean'], changed: ['clean'], other: ['clean'],
  // Nothing gives before the app is started again, and then it goes on by itself.
  stuck: []
};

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
  const run = (action: 'stop' | 'drop' | 'clean' | 'start' | 'merge' | 'ask' | 'keep' | 'remove' | LimitAction, agreed?: string[]) => act(async () => (await invoke('bots:job', { id: job.id, action, ...(agreed ? { agreed } : {}) })).message);
  const drop = async (anchor: HTMLElement) => {
    if (!await askConfirm({
      title: `Drop “${job.title}”?`, anchor, danger: true, confirmLabel: 'Drop job',
      body: job.plain ? 'Its sessions stop. What it already changed in the folder stays as it is.'
        : 'Its sessions stop and its worktree and branch are removed. Anything unfinished, including uncommitted files, is kept in a restore point for 30 days.'
    })) return;
    await run('drop');
  };
  const removeWork = async (anchor: HTMLElement) => {
    setBusy(true);
    let work: BotJobWork;
    // As it is now: somebody may have worked in it since the job ended.
    try { work = await invoke('bots:jobWork', { id: job.id }); } catch (error) { toastError(error); return; } finally { setBusy(false); }
    if (!await askConfirm({ title: `Remove the work of “${job.title}”?`, anchor, danger: true, confirmLabel: 'Remove work', body: <RemovedWork work={work} /> })) return;
    await run('remove', work.agreed);
  };
  // A calm one that holds no work goes by itself, and one that is kept already needs no second yes.
  const held = job.cleanup?.state === 'blocked' ? HELD_ACTIONS[job.cleanup.why ?? 'other'].filter((action) => !job.cleanup?.calm || action === 'remove') : [];
  // What the user wanted removed can still be kept while something is in the way.
  const keeps = held.includes('keep') || held.includes('clean') && (job.discard || job.ended?.outcome === 'dropped' && !job.keep);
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
        {keeps && <Button size="sm" disabled={busy} title="Leaves everything where it is and stops asking" onClick={() => void run('keep')}>Keep work</Button>}
        {held.includes('clean') && <Button size="sm" disabled={busy} onClick={() => void run('clean')}>Clean up again</Button>}
        {held.includes('remove') && <Button size="sm" variant="ghost" disabled={busy} onClick={(e) => void removeWork(e.currentTarget)}>{status === 'kept' ? 'Remove kept work' : 'Remove work'}</Button>}
        {!job.ended && <Button size="sm" variant="ghost" disabled={busy} onClick={(e) => void drop(e.currentTarget)}>Drop</Button>}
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
