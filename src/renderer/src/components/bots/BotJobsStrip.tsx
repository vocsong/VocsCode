/**
 * The one list of a bot's jobs, at the end of its chat: a row each with where it stands, and behind the row what
 * its card says and offers, and what happened to it since the user last wrote.
 */
import { useEffect, useRef, useState } from 'react';
import { jobDetail, mergesItself } from '../../../../shared/bots';
import { resizeObserver } from '../../resize-observer';
import { useBots, type ListedJob } from '../../store/bots';
import { Icon } from '../ui';
import { JOB_LABELS, JobCardBody, JobMark, jobWord } from './BotCards';
import { JobHistory, PrLink } from './JobRecapList';
import { useMinutes } from './minutes';
import './bots.css';

function JobRow({ entry, only }: { entry: ListedJob; only: boolean }) {
  const { id, title, live, status, rows } = entry;
  const bot = useBots((s) => s.bots.find((item) => item.id === live?.job.botId));
  const needsYou = status === 'needs-you';
  // What you chose holds while the job stands where it stood, so one that comes to need you opens by itself.
  const [chosen, setChosen] = useState<{ open: boolean; needsYou: boolean }>();
  const open = chosen?.needsYou === needsYou ? chosen.open : needsYou || only;
  const row = useRef<HTMLLIElement>(null);
  // Bring what you opened into the list's view. Only the list moves: the transcript follows by the list's height.
  useEffect(() => {
    const list = row.current?.parentElement;
    if (!chosen?.open || !row.current || !list) return;
    const [own, view] = [row.current.getBoundingClientRect(), list.getBoundingClientRect()];
    if (own.bottom > view.bottom) list.scrollTop += Math.min(own.bottom - view.bottom, own.top - view.top);
  }, [chosen]);
  const job = live?.job;
  const url = job?.pr?.url ?? rows.findLast((item) => item.url)?.url;
  // With nothing new, or on hold, the row says how the job stands now; opened, its card says that itself.
  const latest = (status === 'on-hold' ? undefined : rows.at(-1)?.text) ?? (live && !open ? jobDetail(live.job, live.status, live.sessions, !!bot && mergesItself(live.job, bot)) : undefined);
  return (
    <li ref={row} data-testid="ongoing-job" data-job-id={id} data-status={status}>
      {/* The whole line toggles; the link on it goes where it says. */}
      <div className="bot-job-head" onClick={(e) => { if (!(e.target as Element).closest('a')) setChosen({ open: !open, needsYou }); }}>
        <button type="button" className="bot-job-toggle" aria-expanded={open}>
          <span className="bot-job-list-mark">{status && <JobMark status={status} />}</span>
          <span className="bot-job-main">
            <span className="ongoing-desc" title={`${title} (${id})`}>{title}</span>
            {latest && <span className="bot-job-latest">{latest}</span>}
          </span>
        </button>
        {job?.pr?.state === 'open' && job.pr.checks === 'failed' && <span className="bot-job-failed">Checks failed</span>}
        {url && <PrLink url={url} />}
        {status && <span className="bot-pill" data-status={status}>{live ? jobWord(live) : JOB_LABELS[status]}</span>}
        <Icon name={open ? 'chevron' : 'chevronRight'} size={12} />
      </div>
      {open && (
        <div className="bot-job-body">
          {job && <JobCardBody job={job} />}
          {rows.length > 0 && <JobHistory rows={rows} url={url} />}
        </div>
      )}
    </li>
  );
}

export function BotJobsStrip({ jobs, onHeight }: { jobs: ListedJob[]; onHeight?: (height: number) => void }) {
  useMinutes();
  const [expanded, setExpanded] = useState(true);
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = strip.current;
    if (!el || !onHeight || typeof ResizeObserver === 'undefined') return;
    const observer = resizeObserver('botJobs', () => onHeight(el.offsetHeight));
    observer.observe(el);
    // The next list may be exactly as tall; it still has to count as new.
    return () => { observer.disconnect(); onHeight(0); };
  }, [onHeight]);
  const needs = jobs.filter(({ status }) => status === 'needs-you').length;
  const updates = jobs.reduce((sum, { rows }) => sum + rows.length, 0);
  return (
    <div ref={strip} className="ongoing-strip ongoing-jobs" role="group" aria-label="Jobs" data-testid="ongoing-jobs" data-needs={needs || undefined}>
      <button type="button" className="bot-jobs-head" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)} data-testid="ongoing-jobs-toggle">
        <Icon name="list" size={12} />
        <strong>Jobs</strong>
        <span className="bot-jobs-faint">{jobs.length}</span>
        {needs > 0 && <span className="bot-jobs-needs">{needs} {needs === 1 ? 'needs' : 'need'} you</span>}
        <span className="spacer" />
        <span className="bot-jobs-faint">{updates ? `${updates} ${updates === 1 ? 'update' : 'updates'} since you wrote` : 'Nothing new since you wrote'}</span>
        <Icon name={expanded ? 'chevron' : 'chevronRight'} size={12} />
      </button>
      {expanded && <ul>{jobs.map((entry) => <JobRow key={entry.id} entry={entry} only={jobs.length === 1} />)}</ul>}
    </div>
  );
}
