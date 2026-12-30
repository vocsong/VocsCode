/** Job updates from before something the user wrote: one folded line in the chat, a row for each job behind it. */
import type { JobRecap } from '../../../../shared/bots';
import { Icon } from '../ui';
import { JOB_LABELS, JobMark } from './BotCards';
import './bots.css';

type Rows = JobRecap['rows'];

export function JobRecapList({ rows }: { rows: Rows }) {
  const entries = Array.from(Map.groupBy(rows, (row) => row.jobId), ([id, own]) => ({
    id, rows: own, title: own.at(-1)?.title ?? id, latest: own.at(-1)?.text, url: own.findLast((row) => row.url)?.url, status: own.at(-1)?.state
  }));
  return (
    <details className="job-recap" data-testid="job-recap">
      <summary className="job-recap-head">
        <Icon name="chevronRight" size={12} className="job-recap-chevron" />
        Earlier job updates · {entries.length} {entries.length === 1 ? 'job' : 'jobs'}
      </summary>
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
                {entry.status && <span className="bot-pill" data-status={entry.status}>{JOB_LABELS[entry.status]}</span>}
                <Icon name="chevronRight" size={12} className="job-recap-chevron" />
              </summary>
              <JobHistory rows={entry.rows} url={entry.url} />
            </details>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Every recorded event of one job. `url`: the pull request its row already links. */
export const JobHistory = ({ rows, url }: { rows: Rows; url?: string }) => (
  <ol className="job-history">
    {rows.map((row, index) => (
      <li key={index}>{row.text}{row.url && row.url !== url && row.url !== rows[index - 1]?.url && <> · <PrLink url={row.url} /></>}</li>
    ))}
  </ol>
);

/** Recorded URLs are GitHub pull requests, so the number is their last part. */
export const PrLink = ({ url }: { url: string }) => {
  const number = url.slice(url.lastIndexOf('/') + 1);
  return <a className="job-recap-pr" href={url} aria-label={`View PR #${number}`} title={`View PR #${number}`}><Icon name="pr" size={11} />#{number}</a>;
};
