/** Which tests really ran for a job's pull request, by system and group. A report only: nothing here holds or frees a change. */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { BotJob } from '@shared/bots';
import { MATRIX_EXEMPTIONS, matrixProblemText, TEST_SYSTEMS, type JobTestMatrix, type MatrixGroup, type TestMatrix as Matrix, type TestSystem } from '@shared/test-matrix';
import { invoke, invokeErrorMessage } from '../../api';
import { Button, Icon, Spinner } from '../ui';

const STATES = { ok: 'Ran', problem: 'Not confirmed', 'not-applicable': 'Not applicable', 'other-run': 'Not in this run', uncounted: 'Job passed, tests not counted' } as const;
const VERDICTS = { complete: 'Complete', incomplete: 'Incomplete', 'nothing-expected': 'No tests expected' } as const;
const SOURCES = { target: 'the target branch', commit: 'the tested commit itself', change: 'this change, because its target has none yet' } as const;

function testsText({ state, tests }: MatrixGroup): string {
  if (state === 'not-applicable' || state === 'other-run') return '–';
  return tests ? `${tests.run} run, ${tests.skipped} skipped` : 'unknown';
}

/** The answer itself, without how it was fetched. */
export function TestMatrixTable({ matrix }: { matrix: Matrix }) {
  const systems = (Object.keys(TEST_SYSTEMS) as TestSystem[]).filter((system) => matrix.systemsNotRun.includes(system) || [...matrix.groups, ...matrix.uncounted].some((entry) => entry.system === system));
  return (
    <>
      <div>{matrix.verdict === 'nothing-expected' ? 'This change needed no test group.' : `${matrix.arrived} of ${matrix.expected} expected test groups ran as they should.`}</div>
      <table className="test-matrix" data-testid="test-matrix">
        <thead><tr><th scope="col">Group</th><th scope="col">Tests</th><th scope="col">Result</th></tr></thead>
        {systems.map((system) => (
          <tbody key={system} data-system={system}>
            <tr><th scope="rowgroup" colSpan={3}>{TEST_SYSTEMS[system]}</th></tr>
            {matrix.systemsNotRun.includes(system) && <tr data-state="not-run"><td>All tests</td><td>–</td><td><b>Not run</b><div>CI has no job for it, so nothing is known.</div></td></tr>}
            {/* One line for a whole suite that this kind of run doesn't have. */}
            {matrix.groups.filter((group) => group.system === system && (group.state !== 'other-run' || group.shard === 1)).map((group) => (
              <tr key={group.artifact} data-state={group.state}>
                <td>{group.title}{group.shards > 1 && group.state !== 'other-run' && ` ${group.shard} of ${group.shards}`}</td>
                <td>{testsText(group)}</td>
                <td>
                  <b>{STATES[group.state]}</b>
                  {group.reason && <div>{`Because ${MATRIX_EXEMPTIONS[group.reason]}.`}</div>}
                  {group.problems.map((problem) => <div key={problem.code}>{matrixProblemText(problem)}</div>)}
                  {group.package && <div>Opened {group.package.name}</div>}
                </td>
              </tr>
            ))}
            {matrix.uncounted.filter((entry) => entry.system === system).map((entry) => (
              <tr key={entry.job} data-state={entry.state}>
                <td>{entry.title}</td><td>{entry.state === 'not-applicable' ? '–' : 'unknown'}</td>
                <td><b>{STATES[entry.state]}</b>{entry.problems.map((problem) => <div key={problem.code}>{matrixProblemText(problem)}</div>)}</td>
              </tr>
            ))}
          </tbody>
        ))}
      </table>
      {matrix.unexpected.length > 0 && <div className="review-warns">Reports that belong to no expected group: {matrix.unexpected.join(', ')}</div>}
      <div className="verify-foot">Commit {matrix.head.slice(0, 8)}. The list of expected groups comes from {SOURCES[matrix.source]}. This only reports and holds nothing. The groups’ numbers come from jobs that run the change itself.</div>
    </>
  );
}

/** Asks GitHub only once it is opened. `about`: what has to be read again when it changes. */
export function TestMatrix({ job, about }: { job: BotJob; about: string }) {
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState<JobTestMatrix>();
  const [busy, setBusy] = useState(false);
  const latest = useRef(0);
  const read = useCallback(async () => {
    const turn = ++latest.current;
    setBusy(true);
    const next = await invoke('bots:testMatrix', { id: job.id }).catch((error: unknown): JobTestMatrix => ({ held: invokeErrorMessage(error) }));
    if (turn !== latest.current) return;
    setAnswer(next);
    setBusy(false);
  }, [job.id]);
  useEffect(() => {
    setAnswer(undefined);
    if (open) void read();
    return () => { latest.current++; };
  }, [open, about, read]);
  const matrix = answer && 'matrix' in answer ? answer.matrix : undefined;
  return (
    <details className="review-body" data-testid="test-matrix-section" data-verdict={matrix?.verdict} open={open} onToggle={(e) => { e.stopPropagation(); setOpen(e.currentTarget.open); }}>
      <summary className="review-head">
        {busy && <Spinner size={12} />}
        <b role="status">Which tests really ran{busy || !answer ? '' : `: ${matrix ? VERDICTS[matrix.verdict] : 'Unknown'}`}</b>
        <span className="spacer" />
        <Icon name="chevronRight" size={12} />
      </summary>
      {open && <>
        {!answer && <div>Asking GitHub…</div>}
        {answer && 'held' in answer && <div>{answer.held}</div>}
        {matrix && <TestMatrixTable matrix={matrix} />}
        <div className="bot-card-actions"><Button size="sm" variant="ghost" disabled={busy} onClick={() => void read()}>Read tests again</Button></div>
      </>}
    </details>
  );
}
