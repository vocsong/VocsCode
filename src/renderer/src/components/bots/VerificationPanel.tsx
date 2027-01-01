/** What exactly holds a job's pull request: four sources side by side, then what is open, why, and who can act. Shows only what is known. */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { BotJob } from '@shared/bots';
import {
  openRequirements, testTotals, VERIFICATION_ACTORS, verificationReasonText, whoCanAct,
  type CheckRun, type JobVerification, type VerificationActor, type VerificationRequirement, type VerificationView
} from '@shared/verification';
import { invoke, invokeErrorMessage } from '../../api';
import { relTime } from '../../format';
import { useBots } from '../../store/bots';
import { Button, Icon, Spinner } from '../ui';
import { TestMatrix } from './TestMatrix';
import { CheckUses } from './Tuning';

/** `good` is only ever given for something that is known to hold. */
type Tone = 'good' | 'bad' | 'open' | 'unknown';
interface Source { name: string; value: string; tone: Tone; raw?: boolean; notes: string[] }

const DECISION = { ready: 'Ready by the develop rules', held: 'Held', 'not-applicable': 'Not judged here' } as const;
const CHECKLIST = { clear: 'Clear', blocked: 'Blocked', 'evidence-needed': 'Evidence needed' } as const;
const STATES = { met: 'Met', waived: 'Waived', advisory: 'Not required', open: 'Open' } as const;
/** Met for these means only that the record can be used, not what it says. */
const RECORDS = new Set(['plan', 'report', 'checklist']);
const ANSWERS = { given: 'yes', refused: 'no', inconclusive: 'no clear answer' } as const;
const KINDS = { review: 'Review', waiver: 'Waiver', approval: 'Approval', merge: 'Merge' } as const;
const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const OTHER = 'It is about something else, so it counts for nothing here.';

/** Proof of an older target, or of one that nobody can name now. */
const isMoved = (view: VerificationView): boolean => view.requirements.some(({ id, state }) => id === 'target-tip' && state === 'open');
/** A good result of the whole is not shown as good while one of its checks is open. */
const holds = (view: VerificationView): boolean => !view.requirements.some(({ source, state }) => source === 'engine' && state === 'open');
const MOVED = 'The target branch has moved since, or can’t be read.';

function engineSource(view: VerificationView): Source {
  const { outcome, current, level, environment } = view.engine;
  if (!outcome) return { name: 'Engine outcome', value: 'Unknown', tone: 'unknown', notes: ['No report of this commit was found.'] };
  const { run, skipped, unknown, notRun } = testTotals(view);
  const bad = view.requirements.filter(({ engineStatus }) => engineStatus && engineStatus !== 'PASS' && engineStatus !== 'NOT_RUN');
  return {
    name: 'Engine outcome', value: outcome, raw: true, tone: !current ? 'unknown' : outcome === 'PASS' ? isMoved(view) ? 'unknown' : holds(view) ? 'good' : 'open' : outcome === 'PASS_WITH_EXCEPTIONS' ? 'open' : 'bad',
    notes: current ? [
      ...(isMoved(view) ? [MOVED] : []),
      ...(outcome === 'FAIL' && bad.length && bad.every(({ onlySkips }) => onlySkips) ? ['No test failed. It says FAIL because tests were skipped.'] : []),
      `${many(run, 'test')} run, ${skipped} skipped`,
      ...(unknown ? [`Tests unknown in ${many(unknown, 'check')}`] : []),
      ...(notRun ? [`${many(notRun, 'test check')} without a recorded run`] : []),
      [level, environment.platform].filter(Boolean).join(' · ')
    ] : [OTHER]
  };
}

function checklistSource(view: VerificationView): Source {
  const { result, current, blocked, evidence } = view.checklist;
  if (!result) return { name: 'Develop checklist', value: 'Unknown', tone: 'unknown', notes: ['No checklist of this commit was found.'] };
  return {
    name: 'Develop checklist', value: CHECKLIST[result], tone: !current ? 'unknown' : result === 'clear' ? isMoved(view) ? 'unknown' : holds(view) ? 'good' : 'open' : result === 'blocked' ? 'bad' : 'open',
    notes: !current ? [OTHER] : result === 'clear' ? [...(isMoved(view) ? [MOVED] : []), 'A clear local list. The rest still counts.'] : [blocked.length ? `${blocked.length} blocked.` : 'Nothing is blocked.', ...(evidence.length ? [`${many(evidence.length, 'item')} ${evidence.length === 1 ? 'needs' : 'need'} evidence.`] : [])]
  };
}

function hostedSource({ requirements }: VerificationView): Source {
  const checks = requirements.filter(({ source }) => source === 'ci');
  const codes = new Set(checks.filter(({ state }) => state === 'open').flatMap(({ reasons }) => reasons.map(({ code }) => code)));
  const [value, tone]: [string, Tone] = !checks.length ? ['Unknown', 'unknown'] : codes.has('ci-not-successful') ? ['Not passed', 'bad'] : codes.has('ci-pending') ? ['Running', 'open']
    : codes.has('ci-missing') ? ['Not started', 'open'] : codes.has('ci-other-base') ? ['Passed on an older target', 'open'] : codes.size ? ['Passed, target unconfirmed', 'unknown'] : ['Passed', 'good'];
  return { name: 'Hosted CI', value, tone, notes: checks.length ? [`${checks.filter(({ state }) => state === 'met').length} of ${many(checks.length, 'check')} confirmed`, 'GitHub doesn’t say how many tests ran.'] : ['GitHub could not be read.'] };
}

function peopleSource({ requirements }: VerificationView): Source {
  const asked = requirements.filter(({ source }) => source === 'people');
  if (!asked.length) return { name: 'People’s decisions', value: 'Unknown', tone: 'unknown', notes: ['What is needed isn’t known.'] };
  const open = asked.filter(({ state }) => state === 'open');
  const refused = open.some(({ reasons }) => reasons.some(({ code }) => code === 'review-refused' || code === 'approval-refused'));
  return {
    name: 'People’s decisions', value: `${asked.length - open.length} of ${asked.length} given`, tone: refused ? 'bad' : open.length ? 'open' : 'good',
    notes: open.length ? [`Open: ${open.map(({ title }) => title).join(', ')}`] : []
  };
}

/** One run with its tests. A number nobody recorded is called unknown. */
function runText({ runner, environment, result, tests: { run, skipped, failed } }: CheckRun, hasTests: boolean | undefined): string {
  const tests = run === null && skipped === null ? 'tests unknown' : `${run === null ? 'unknown' : run} run, ${skipped === null ? 'unknown' : skipped} skipped${failed ? `, ${failed} failed` : ''}`;
  return [runner.name, result, ...(hasTests || run !== null ? [tests] : []), ...(environment.platform ? [environment.platform] : [])].join(' · ');
}

function Requirement({ item, view }: { item: VerificationRequirement; view: VerificationView }) {
  const { id, title, state, engineStatus, onlySkips, runs, reasons, decisions } = item;
  const by = view.decisions.filter(({ decision }) => decisions.includes(decision.id)).map(({ decision }) => decision.who.name);
  return (
    <li data-testid="verification-item" data-id={id} data-state={state}>
      <div><b>{title}</b>{state !== 'open' && <span className="verify-state" data-state={state}>{state === 'met' && RECORDS.has(id) ? 'Found, for this commit' : STATES[state]}{by.length > 0 && ` by ${by.join(', ')}`}</span>}</div>
      {engineStatus && <div className="mono">{id} · engine {engineStatus}</div>}
      {runs.map((run) => <div key={run.id}>{runText(run, item.hasTests)}</div>)}
      {onlySkips && <div className="verify-reason">No test failed. The engine says FAIL because tests were skipped.</div>}
      {reasons.filter(({ code }) => !onlySkips || code !== 'check-failed').map((reason, at) => <div key={at} className="verify-reason">{verificationReasonText(reason)}</div>)}
    </li>
  );
}

function Decisions({ decisions }: Pick<VerificationView, 'decisions'>) {
  return (
    <ul>
      {decisions.map(({ decision: { id, kind, who, outcome, subject, independence, limits, reason, risk }, counts, reasons }) => (
        <li key={id} data-testid="verification-decision" data-counts={counts}>
          <div><b>{KINDS[kind]}{subject.check ? ` of ${subject.check}` : ''}: {ANSWERS[outcome]}</b> by {who.name}{who.kind === 'agent' && ' (an agent)'} for {subject.head.slice(0, 8)}</div>
          <div>{counts ? 'Counts' : outcome === 'refused' && !reasons.length ? 'Keeps it open' : 'Doesn’t count'}{independence && ` · ${{ same: 'Same model family', different: 'Different model family', unknown: 'Model family unknown' }[independence.family]}`}</div>
          {reasons.map((item, at) => <div key={at} className="verify-reason">{verificationReasonText(item)}</div>)}
          {[...(reason ? [`Reason: ${reason}`] : []), ...(risk ? [risk] : []), ...limits].map((text) => <div key={text}>{text}</div>)}
        </li>
      ))}
    </ul>
  );
}

/** The answer itself, without how it was fetched. */
export function VerificationDetails({ view }: { view: VerificationView }) {
  const open = openRequirements(view);
  const settled = view.requirements.filter(({ state }) => state !== 'open');
  const groups = (Object.keys(VERIFICATION_ACTORS) as VerificationActor[]).map((actor) => ({ actor, items: open.filter((item) => whoCanAct(item) === actor) })).filter(({ items }) => items.length);
  return (
    <>
      <div className="verify-sources" data-testid="verification-sources">
        {[engineSource(view), checklistSource(view), hostedSource(view), peopleSource(view)].map(({ name, value, tone, raw, notes }) => (
          <section key={name} data-tone={tone} aria-label={name}>
            <h4>{name}</h4>
            <b className={raw ? 'mono' : undefined}>{value}</b>
            {notes.filter(Boolean).map((note) => <div key={note}>{note}</div>)}
          </section>
        ))}
      </div>
      <div data-testid="verification-decision-line"><b>Develop decision: {DECISION[view.develop]}</b>{open.length > 0 && ` · ${open.length} open`}. It doesn’t change the engine’s outcome and is not permission to merge.</div>
      {groups.map(({ actor, items }) => (
        <section key={actor} className="verify-group" data-testid="verification-actor" data-actor={actor}>
          <h4>Who can act: {VERIFICATION_ACTORS[actor].name} ({items.length})</h4>
          <span>{VERIFICATION_ACTORS[actor].can}</span>
          <ul>{items.map((item) => <Requirement key={item.id} item={item} view={view} />)}</ul>
        </section>
      ))}
      {settled.length > 0 && <details data-testid="verification-settled"><summary>{many(settled.length, 'item')} not open</summary><ul>{settled.map((item) => <Requirement key={item.id} item={item} view={view} />)}</ul></details>}
      {view.decisions.length > 0 && <details data-testid="verification-decisions"><summary>{many(view.decisions.length, 'recorded decision')}</summary><Decisions decisions={view.decisions} /></details>}
      {view.engine.reasons.length > 0 && <details><summary>The engine’s own reasons</summary><ul>{view.engine.reasons.map(({ code, check, detail }, at) => <li key={at} className="mono">{[code, check, detail].filter(Boolean).join(' · ')}</li>)}</ul></details>}
      <div className="verify-foot">The engine’s records are local and not signed. They name commits, not a pull request. Proof that is only written in the pull request isn’t read here, so its item stays open.</div>
    </>
  );
}

/** Reads when it is opened and when the pull request or its review changes. Closed, it asks nobody anything. */
export function VerificationPanel({ job }: { job: BotJob }) {
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState<JobVerification>();
  const [failed, setFailed] = useState<string>();
  const [busy, setBusy] = useState(false);
  const latest = useRef(0);
  const review = useBots((s) => s.reviews?.find((entry) => entry.jobId === job.id)?.rounds.map(({ id, status, unverifiable }) => `${id}${status}${unverifiable ?? ''}`).join());
  const { pr } = job;
  const shown = !!pr && !job.plain && !job.ended;
  const about = [job.id, pr?.url, pr?.head, pr?.base, pr?.state, pr?.checks, review].join('|');
  const read = useCallback(async () => {
    const turn = ++latest.current;
    setBusy(true);
    try {
      const next = await invoke('bots:verification', { id: job.id });
      if (turn !== latest.current) return;
      setAnswer(next);
      setFailed(undefined);
    } catch (error) {
      // What was read before may no longer be true.
      if (turn !== latest.current) return;
      setAnswer(undefined);
      setFailed(invokeErrorMessage(error));
    } finally {
      if (turn === latest.current) setBusy(false);
    }
  }, [job.id]);
  useEffect(() => {
    // An answer from before this change may no longer be true.
    setAnswer(undefined);
    setFailed(undefined);
    if (open && shown) void read();
    return () => { latest.current++; };
  }, [open, shown, about, read]);
  if (!shown) return null;
  const got = answer && 'view' in answer ? answer.view : undefined;
  // Right after a push, GitHub and the job can name different commits for a moment.
  const other = got?.subject.head && pr.head && got.subject.head !== pr.head ? got.subject.head : undefined;
  const view = other ? undefined : got;
  return (
    <details className="review-panel verify-panel" data-testid="verification-panel" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="review-head">
        {busy && <Spinner size={12} />}
        <b role="status" data-ready={!busy && view?.develop === 'ready' || undefined}>What holds this change{busy ? '' : view ? `: ${DECISION[view.develop]}` : failed || answer ? ': Unknown' : ''}</b>
        <span className="spacer" />
        {view && <span>{openRequirements(view).length} open</span>}
        <Icon name="chevronRight" size={12} />
      </summary>
      {open && <div className="verify-body">
        {!answer && !failed && <div>Reading the records and GitHub…</div>}
        {failed && <div className="review-warns">Unknown: it could not be read. {failed}</div>}
        {answer && 'held' in answer && <div>{answer.held}</div>}
        {other && <div>GitHub names commit {other.slice(0, 8)} and the job {pr.head?.slice(0, 8)}. Read again in a moment.</div>}
        {view && <VerificationDetails view={view} />}
        <TestMatrix job={job} about={about} />
        {view && answer && 'uses' in answer && answer.uses && <CheckUses uses={answer.uses} />}
        <div className="bot-card-actions">
          <Button size="sm" variant="ghost" disabled={busy} title="Reads again. Runs no check." onClick={() => void read()}>Read again</Button>
          {view && answer && 'at' in answer && <span className="verify-foot">Read {relTime(answer.at)}, commit {view?.subject.head?.slice(0, 8) ?? 'unknown'}</span>}
        </div>
      </div>}
    </details>
  );
}
