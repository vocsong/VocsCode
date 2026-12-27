/** A bot's open jobs in its chat's activity strip: the panel's words and states, one line each. */
import { useState } from 'react';
import { jobDetail, mergesItself } from '../../../../shared/bots';
import { toastError, useStore } from '../../store';
import { useBots, type OpenJob } from '../../store/bots';
import { Icon, Spinner } from '../ui';
import { JOB_LABELS } from './BotCards';

function JobRow({ entry: { job, status, sessions } }: { entry: OpenJob }) {
  const bot = useBots((s) => s.bots.find((candidate) => candidate.id === job.botId));
  const label = JOB_LABELS[status];
  // The pill already says the state itself.
  const detail = jobDetail(job, status, sessions, !!bot && mergesItself(job, bot)).split(' · ').filter((part) => part !== label).join(' · ');
  const [first] = sessions;
  const line = (
    <>
      {status === 'working' ? <Spinner size={12} /> : <Icon name={status === 'needs-you' ? 'alert' : status === 'queued' ? 'clock' : status === 'review' ? 'pr' : 'activity'} size={12} />}
      <span className="ongoing-desc" title={job.title}>{job.title}</span>
      {detail && <span className="ongoing-meta muted small" title={detail}>{detail}</span>}
      <span className="spacer" />
      <span className="bot-pill" data-status={status}>{label}</span>
    </>
  );
  const shared = { 'data-testid': 'ongoing-job', 'data-job-id': job.id, 'data-status': status };
  // A queued job has no session to open yet.
  return first ? <button type="button" className="ongoing-head ongoing-toggle ongoing-job" onClick={() => void useStore.getState().setActive(first.id).catch(toastError)} {...shared}>{line}</button>
    : <div className="ongoing-head ongoing-job" {...shared}>{line}</div>;
}

export function BotJobsStrip({ jobs }: { jobs: OpenJob[] }) {
  const [expanded, setExpanded] = useState(true);
  const needs = jobs.filter(({ status }) => status === 'needs-you').length;
  const [only] = jobs;
  return (
    <div className="ongoing-strip ongoing-jobs" role="status" data-testid="ongoing-jobs" data-needs={needs || undefined}>
      {jobs.length === 1 && only ? <JobRow entry={only} /> : (
        <>
          <button type="button" className="ongoing-head ongoing-toggle" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)} data-testid="ongoing-jobs-toggle">
            <Icon name="list" size={12} />
            <span className="ongoing-headline">{jobs.length} open jobs</span>
            {needs > 0 && <span className="ongoing-needs">{needs} {needs === 1 ? 'needs' : 'need'} you</span>}
            <span className="spacer" />
            <Icon name={expanded ? 'chevron' : 'chevronRight'} size={12} />
          </button>
          {expanded && <ul className="ongoing-list">{jobs.map((entry) => <li key={entry.job.id}><JobRow entry={entry} /></li>)}</ul>}
        </>
      )}
    </div>
  );
}
