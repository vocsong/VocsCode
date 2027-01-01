/** What checks and reviews of one project took, in time and tokens. Shows only what was recorded, and starts nothing. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { P95_SAMPLE, type ProjectCosts as Costs, type Spread } from '@shared/check-costs';
import { invoke, invokeErrorMessage } from '../../api';
import { fmtCost, fmtDuration, fmtStamp, fmtTokens } from '../../format';
import { Button } from '../ui';
import './bots.css';

const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const time = (ms: number | null) => ms === null ? 'Unknown' : fmtDuration(Math.round(ms)) || '0s';
const slow = ({ p95, sample }: Spread) => p95 === null && sample ? 'Too few' : time(p95);

function Times({ caption, name, rows }: { caption: string; name: string; rows: readonly (readonly [string, Spread])[] }) {
  return (
    <table>
      <caption>{caption}</caption>
      <thead><tr><th scope="col">{name}</th><th scope="col">Half took at most</th><th scope="col">95% took at most</th><th scope="col">Together</th><th scope="col">Counted</th></tr></thead>
      <tbody>{rows.map(([label, spread]) => (
        <tr key={label}><th scope="row">{label}</th><td>{time(spread.median)}</td><td>{slow(spread)}</td><td>{spread.sample ? time(spread.total) : 'Unknown'}</td><td>{spread.sample}{spread.unknown > 0 && `, ${spread.unknown} unknown`}</td></tr>
      ))}</tbody>
    </table>
  );
}

/** Part of the project's Verification view. Reads once it is unfolded, since a project can have many reports. */
export function ProjectCosts({ root }: { root: string }) {
  const [open, setOpen] = useState(false);
  const [costs, setCosts] = useState<Costs>();
  const [failed, setFailed] = useState<string>();
  const latest = useRef(0);
  const read = useCallback(async () => {
    const turn = ++latest.current;
    setCosts(undefined);
    setFailed(undefined);
    try {
      const next = await invoke('bots:projectCosts', { root });
      if (turn === latest.current) setCosts(next);
    } catch (error) {
      if (turn === latest.current) setFailed(invokeErrorMessage(error));
    }
  }, [root]);
  useEffect(() => {
    if (open) void read();
    return () => { latest.current++; };
  }, [open, read]);
  return (
    <details className="project-costs" data-testid="project-costs" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>What checks and reviews cost</summary>
      {open && (failed ? <><div className="review-warns" role="alert">Unknown: it could not be read. {failed}</div><div><Button size="sm" onClick={() => void read()}>Read again</Button></div></>
        : costs ? <Recorded costs={costs} /> : <div role="status">Reading the records…</div>)}
    </details>
  );
}

function Recorded({ costs }: { costs: Costs }) {
  const { reviews, checks } = costs;
  const amount = ({ total, sample, unknown }: { total: number; sample: number; unknown: number }, format: (value: number) => string) =>
    sample ? `${format(total)}${unknown ? `, and ${many(unknown, 'session')} unknown` : ''}` : 'Unknown';
  return (
    <>
      <section aria-label="Reviews">
        <h4>Reviews</h4>
        {reviews.sessions ? <>
          <dl>
            <div><dt>Sessions over</dt><dd>{reviews.sessions}</dd></div>
            <div><dt>Tokens</dt><dd>{amount(reviews.tokens, fmtTokens)}</dd></div>
            <div><dt>Model cost</dt><dd>{amount(reviews.usd, fmtCost)}</dd></div>
          </dl>
          <Times caption="Time of reviews" name="Time" rows={[['Waiting', reviews.waiting], ['Working', reviews.running], ['Both', reviews.total]]} />
          <p>Only reviews the app still keeps: those of deleted bots, and of jobs long gone, are not counted. Tokens and cost as the agent reported them. A subscription doesn’t bill this cost.</p>
        </> : <p>No review of this project is over yet.</p>}
      </section>
      <section aria-label="Checks">
        <h4>Checks on this computer</h4>
        {checks.reports ? <>
          <dl>
            <div><dt>Reports</dt><dd>{checks.reports}{checks.since !== null && `, since ${fmtStamp(checks.since)}`}</dd></div>
            <div><dt>Time together</dt><dd>{checks.runs.sample ? time(checks.runs.total) : 'Unknown'}</dd></div>
            <div><dt>Ran again on the same</dt><dd>{checks.repeated.runs ? `${many(checks.repeated.runs, 'run')}, ${time(checks.repeated.ms)}` : 'None'}</dd></div>
          </dl>
          <Times caption="Time of checks" name="Check" rows={[['All runs', checks.runs], ...checks.checks.map(({ check, running }) => [check, running] as const)]} />
          <p>“The same” means the same files, base, check and tools. Some of these runs were wanted, such as a second look by a verifier.</p>
        </> : <p>No check report of this project is on file.</p>}
        {checks.unreadable > 0 && <p className="review-warns">{many(checks.unreadable, 'report')} could not be read and {checks.unreadable === 1 ? 'is' : 'are'} not counted.</p>}
        {checks.older > 0 && <p>{many(checks.older, 'older report')} not counted.</p>}
      </section>
      <p>Not known here: how long checks waited, and minutes on GitHub’s runners. “Too few” means fewer than {P95_SAMPLE} were counted.</p>
    </>
  );
}
