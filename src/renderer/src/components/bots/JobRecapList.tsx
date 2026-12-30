/** A bot chat's Job updates: where each job stands in a row, and everything that happened to it behind the row. */
import type { BotJobStatus, JobRecap } from '../../../../shared/bots';
import { useStore } from '../../store';
import { useBots, withStatus } from '../../store/bots';
import { Icon } from '../ui';
import { JOB_LABELS, JobMark, jobWord } from './BotCards';
import { useMinutes } from './minutes';
import './bots.css';

type Rows = JobRecap['rows'];

/** Jobs that want you lead, and those nothing more will happen to close the list. */
const rank = (status: BotJobStatus | undefined): number => (status === 'needs-you' ? 0 : status === 'done' || status === 'dropped' || status === 'kept' ? 2 : 1);

/** `newest`: the last recap of the chat follows its jobs as they are now; earlier ones keep what they recorded. */
export function JobRecapList({ rows, newest }: { rows: Rows; newest: boolean }) {
  useMinutes();
  const jobs = useBots((s) => s.jobs);
  const sessions = useStore((s) => s.sessions);
  const entries = Array.from(Map.groupBy(rows, (row) => row.jobId), ([id, own]) => {
    const job = newest ? jobs.find((entry) => entry.id === id) : undefined;
    const now = job && withStatus(job, sessions);
    const status = now ? now.status : own.at(-1)?.state;
    const word = now ? jobWord(now) : status && JOB_LABELS[status];
    return { id, rows: own, title: own.at(-1)?.title ?? id, latest: own.at(-1)?.text, url: own.findLast((row) => row.url)?.url, status, word };
  }).sort((a, b) => rank(a.status) - rank(b.status));
  const needs = entries.filter((entry) => entry.status === 'needs-you').length;
  return (
    <section className="job-recap" aria-label="Job updates" data-testid="job-recap">
      <div className="job-recap-head">
        <Icon name="list" size={12} />
        <strong>Job updates</strong>
        <span className="job-recap-count">{entries.length} {entries.length === 1 ? 'job' : 'jobs'}</span>
        {needs > 0 && <span className="job-recap-needs">{needs} {needs === 1 ? 'needs' : 'need'} you</span>}
      </div>
      <ul>
        {entries.map((entry) => (
          <li key={entry.id} data-testid="job-recap-row" data-status={entry.status}>
            <details>
              <summary>
                <span className="job-recap-mark">{entry.status && <JobMark status={entry.status} />}</span>
                <span className="job-recap-main">
                  <span className="job-recap-title" title={`${entry.title} (${entry.id})`}>{entry.title}</span>
                  <span className="job-recap-latest">{entry.latest}</span>
                </span>
                {entry.url && <PrLink url={entry.url} />}
                {entry.status && <span className="bot-pill" data-status={entry.status}>{entry.word}</span>}
                <Icon name="chevronRight" size={12} className="job-recap-chevron" />
              </summary>
              <ol>
                {entry.rows.map((row, index) => (
                  <li key={index}>{row.text}{row.url && row.url !== entry.url && row.url !== entry.rows[index - 1]?.url && <> · <PrLink url={row.url} /></>}</li>
                ))}
              </ol>
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Recorded URLs are GitHub pull requests, so the number is their last part. */
const PrLink = ({ url }: { url: string }) => {
  const number = url.slice(url.lastIndexOf('/') + 1);
  return <a className="job-recap-pr" href={url} aria-label={`View PR #${number}`} title={`View PR #${number}`}><Icon name="pr" size={11} />#{number}</a>;
};
