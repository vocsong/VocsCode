/** A bot's open jobs in its chat's activity strip: a line each, over what the job's card says and offers. */
import { useEffect, useRef, useState } from 'react';
import type { OpenJob } from '../../store/bots';
import { Icon, Spinner } from '../ui';
import { JOB_LABELS, JobCardBody } from './BotCards';

function JobLine({ entry: { job, status } }: { entry: OpenJob }) {
  return (
    <>
      {status === 'working' ? <Spinner size={12} /> : <Icon name={status === 'needs-you' ? 'alert' : status === 'queued' ? 'clock' : status === 'review' ? 'pr' : 'activity'} size={12} />}
      <span className="ongoing-desc" title={job.title}>{job.title}</span>
      <span className="spacer" />
      <span className="bot-pill" data-status={status}>{JOB_LABELS[status]}</span>
    </>
  );
}

const rowProps = ({ job, status }: OpenJob) => ({ 'data-testid': 'ongoing-job', 'data-job-id': job.id, 'data-status': status });

function JobRow({ entry }: { entry: OpenJob }) {
  const needsYou = entry.status === 'needs-you';
  // What you chose holds while the job stands where it stood, so one that comes to need you opens by itself.
  const [chosen, setChosen] = useState<{ open: boolean; needsYou: boolean }>();
  const open = chosen?.needsYou === needsYou ? chosen.open : needsYou;
  const row = useRef<HTMLLIElement>(null);
  // Bring what you opened into the list's view. Only the list moves: the transcript follows by the strip's height.
  useEffect(() => {
    const list = row.current?.parentElement;
    if (!chosen?.open || !row.current || !list) return;
    const [own, view] = [row.current.getBoundingClientRect(), list.getBoundingClientRect()];
    if (own.bottom > view.bottom) list.scrollTop += Math.min(own.bottom - view.bottom, own.top - view.top);
  }, [chosen]);
  return (
    <li ref={row} {...rowProps(entry)}>
      <button type="button" className="ongoing-head ongoing-toggle" aria-expanded={open} onClick={() => setChosen({ open: !open, needsYou })}>
        <JobLine entry={entry} />
        <Icon name={open ? 'chevron' : 'chevronRight'} size={12} />
      </button>
      {open && <div className="ongoing-job-body"><JobCardBody job={entry.job} /></div>}
    </li>
  );
}

export function BotJobsStrip({ jobs, onHeight }: { jobs: OpenJob[]; onHeight?: (height: number) => void }) {
  const [expanded, setExpanded] = useState(true);
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = strip.current;
    if (!el || !onHeight || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => onHeight(el.offsetHeight));
    observer.observe(el);
    // The next strip may be exactly as tall; it still has to count as new.
    return () => { observer.disconnect(); onHeight(0); };
  }, [onHeight]);
  const needs = jobs.filter(({ status }) => status === 'needs-you').length;
  const [only] = jobs;
  return (
    <div ref={strip} className="ongoing-strip ongoing-jobs" role="group" aria-label="Open jobs" data-testid="ongoing-jobs" data-needs={needs || undefined}>
      {jobs.length === 1 && only ? (
        <div {...rowProps(only)}>
          <div className="ongoing-head"><JobLine entry={only} /></div>
          <div className="ongoing-job-body"><JobCardBody key={only.job.id} job={only.job} /></div>
        </div>
      ) : (
        <>
          <button type="button" className="ongoing-head ongoing-toggle" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)} data-testid="ongoing-jobs-toggle">
            <Icon name="list" size={12} />
            <span className="ongoing-headline">{jobs.length} open jobs</span>
            {needs > 0 && <span className="ongoing-needs">{needs} {needs === 1 ? 'needs' : 'need'} you</span>}
            <span className="spacer" />
            <Icon name={expanded ? 'chevron' : 'chevronRight'} size={12} />
          </button>
          {expanded && <ul className="ongoing-list">{jobs.map((entry) => <JobRow key={entry.job.id} entry={entry} />)}</ul>}
        </>
      )}
    </div>
  );
}
