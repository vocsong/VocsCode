/** Reviews the user asks for in a session of their own: what one would send where, before it starts, and what came of it. */
import { useEffect, useRef, useState } from 'react';
import { HARNESS_BY_ID } from '../../../shared/harness-meta';
import { modelRefName } from '../../../shared/model-names';
import { findingsMessage, isLiveOwn, reportText, type OwnQuote, type OwnReview, type OwnRunner, type OwnWhat } from '../../../shared/own-review';
import { AXIS_WORDS, criteriaOf, overallStatus, STATUS_WORDS } from '../../../shared/review';
import type { SessionMeta } from '../../../shared/types';
import { invoke, invokeErrorMessage } from '../api';
import { relTime } from '../format';
import { toastError, useStore } from '../store';
import { canUseBots, useBots } from '../store/bots';
import { Round } from './bots/ReviewPanel';
import './bots/bots.css';
import { Button, Field, Modal, Spinner } from './ui';

const NONE: OwnReview[] = [];
const short = (sha: string) => sha.slice(0, 8);
const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const keyOf = (runner: OwnRunner) => (runner.kind === 'bot' ? runner.botId : 'session');

/** What the session has at first: its own change, else what is uncommitted. A plain folder's files are for the user to choose. */
function firstOf({ change, files, plain }: OwnQuote): OwnWhat | undefined {
  if (plain) return { kind: 'files', files: [] };
  if (change) return { kind: 'change' };
  return files.length ? { kind: 'files', files } : undefined;
}

function Dialog({ session, onClose }: { session: SessionMeta; onClose: () => void }) {
  const [quote, setQuote] = useState<OwnQuote>();
  const [what, setWhat] = useState<OwnWhat>();
  const [on, setOn] = useState<OwnRunner>();
  const [task, setTask] = useState('');
  const [criteria, setCriteria] = useState('');
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(true);
  const asked = useRef(0);

  // Everything shown here is asked for again once something else is chosen, so a start is only ever for what is on screen.
  const ask = (nextWhat: OwnWhat | undefined, nextOn: OwnRunner | undefined, wait = 0) => {
    const turn = ++asked.current;
    setWhat(nextWhat);
    setOn(nextOn);
    setBusy(true);
    setProblem(undefined);
    setTimeout(() => {
      if (asked.current !== turn) return;
      invoke('bots:ownReviewQuote', { sessionId: session.id, ...(nextWhat ? { what: nextWhat } : {}), ...(nextOn ? { on: nextOn } : {}) }).then((next) => {
        if (asked.current !== turn) return;
        const first = nextWhat ? undefined : firstOf(next);
        setQuote(next);
        // The session's own change is reviewed on its own settings. For anything else the user says so.
        if (first) ask(first, nextOn ?? (first.kind === 'change' ? { kind: 'session' } : undefined));
        else setBusy(false);
      }, (error: unknown) => { if (asked.current === turn) { setProblem(invokeErrorMessage(error)); setBusy(false); } });
    }, wait);
  };
  useEffect(() => { ask(undefined, undefined); return () => { asked.current++; }; }, [session.id]);

  const wanted = criteriaOf(criteria);
  const sessions = wanted.length ? 2 : 1;
  const chosen = what?.kind === 'files' ? what.files : [];
  const start = async () => {
    if (!what || !on || !quote?.agreement) return;
    setBusy(true);
    try {
      const { message } = await invoke('bots:ownReview', { sessionId: session.id, what, on, agreement: quote.agreement, task, criteria: wanted });
      useStore.getState().toast(message, 'success');
      onClose();
    } catch (error) {
      ask(what, on);
      setProblem(invokeErrorMessage(error));
    }
  };
  const pick = (next: OwnWhat) => ask(next, on ?? (next.kind === 'change' ? { kind: 'session' } : undefined));
  const plain = quote?.plain;
  return (
    <Modal title="Review this change" onClose={onClose} width={620} closeLabel="Close without a review" footer={<>
      <Button variant="ghost" onClick={onClose}>Cancel</Button>
      <Button variant="primary" disabled={busy || !quote?.agreement || !!quote.held} onClick={() => void start()}>Start review</Button>
    </>}>
      {!quote ? problem ? <p role="alert">{problem}</p> : <Spinner /> : (
        <div className="review-costs own-review-dialog" data-testid="own-review-dialog">
          <fieldset>
            <legend>What to review</legend>
            {!plain && <label><input type="radio" name="own-what" checked={what?.kind === 'change'} onChange={() => pick({ kind: 'change' })} />{quote.change ? `Everything since ${quote.change.target}, ${many(quote.change.commits, 'commit')}` : 'Everything since the target branch'}</label>}
            {!plain && quote.commits.length > 0 && <label><input type="radio" name="own-what" checked={what?.kind === 'commit'} onChange={() => { const [first] = quote.commits; if (first) pick({ kind: 'commit', sha: first.sha }); }} />One commit</label>}
            {what?.kind === 'commit' && <select aria-label="Commit" value={what.sha} onChange={(e) => pick({ kind: 'commit', sha: e.target.value })}>{quote.commits.map(({ sha, title, at }) => <option key={sha} value={sha}>{short(sha)} · {title} · {relTime(at)}</option>)}</select>}
            {(plain || quote.files.length > 0) && <label><input type="radio" name="own-what" checked={what?.kind === 'files'} onChange={() => pick({ kind: 'files', files: plain ? [] : quote.files })} />{plain ? 'Files of this folder, as they are now' : `Uncommitted files, as they are now (${quote.files.length})`}</label>}
            {what?.kind === 'files' && (
              <div className="own-review-files" role="group" aria-label="Files">
                <div><Button size="sm" variant="ghost" onClick={() => ask({ kind: 'files', files: quote.files }, on)}>All</Button><Button size="sm" variant="ghost" onClick={() => ask({ kind: 'files', files: [] }, on)}>None</Button> {chosen.length} of {quote.files.length} chosen</div>
                {quote.files.map((name) => <label key={name}><input type="checkbox" checked={chosen.includes(name)} onChange={(e) => ask({ kind: 'files', files: e.target.checked ? [...chosen, name] : chosen.filter((entry) => entry !== name) }, on, 250)} /><span className="mono">{name}</span></label>)}
                {quote.moreFiles && <div>{quote.moreFiles} more can’t be listed. Choose a smaller folder for those.</div>}
              </div>
            )}
          </fieldset>
          <Field label="Run it on">
            <select value={on ? keyOf(on) : ''} onChange={(e) => ask(what, quote.runners.find(({ runner }) => keyOf(runner) === e.target.value)?.runner)}>
              {!on && <option value="">Choose first…</option>}
              {quote.runners.map(({ runner, name }) => <option key={keyOf(runner)} value={keyOf(runner)}>{name}</option>)}
            </select>
          </Field>
          <Field label="What it is for (optional)"><textarea rows={2} value={task} maxLength={20_000} onChange={(e) => setTask(e.target.value)} /></Field>
          <Field label="Your criteria, one per line (optional)" hint="A second reviewer checks each of them. Without any, only defects and broken project rules are looked for.">
            <textarea rows={2} value={criteria} onChange={(e) => setCriteria(e.target.value)} />
          </Field>
          {quote.harness && (
            <ul data-testid="own-review-costs">
              <li><b>{many(sessions, 'extra session')}</b>: Standards looks for defects and broken project rules{wanted.length > 0 && ', then Spec checks your criteria'}. It can’t change or run anything, and nothing is repaired by itself.</li>
              <li>{HARNESS_BY_ID[quote.harness].name}, {quote.model ? modelRefName(quote.model) : `${HARNESS_BY_ID[quote.harness].name}’s own default model`}{quote.effort && `, ${quote.effort} effort`}. It counts toward your subscription or API bill; how much isn’t known beforehand.</li>
              {quote.sendsTo && <li><b>Goes to {quote.sendsTo}</b>: {what?.kind === 'files' ? plain ? 'the chosen files' : 'the chosen files, and the other files of the last commit except those left out below' : 'every file of the commit, not only the changed ones'}, from <span className="mono">{quote.root}</span>, with what you write here.</li>}
            </ul>
          )}
          <Left out={quote.leftOut} />
          {(problem ?? quote.held) && <p className="review-warns" role="status" data-testid="own-review-held">{problem ?? quote.held}</p>}
          {busy && <Spinner size={12} />}
        </div>
      )}
    </Modal>
  );
}

function Left({ out }: { out: OwnReview['leftOut'] }) {
  if (!out.length) return null;
  return <details data-testid="own-review-left-out"><summary>{out.length} left out</summary><ul>{out.map(({ path, why }) => <li key={`${path} ${why}`}><span className="mono">{path}</span> {why}</li>)}</ul></details>;
}

function Result({ review, open, card = false }: { review: OwnReview; open: boolean; /** In the session, where it can be put away. */ card?: boolean }) {
  const known = useStore((s) => s.sessions);
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const status = overallStatus(review);
  if (!status) return null;
  const live = isLiveOwn(review);
  const findings = review.rounds.reduce((sum, round) => sum + round.findings.length, 0);
  const act = (work: () => Promise<unknown>) => { setBusy(true); void work().catch(toastError).finally(() => setBusy(false)); };
  const about = review.kind === 'files' ? `${many(review.files?.length ?? 0, 'file')} by content` : undefined;
  return (
    <section className="review-panel own-review" data-testid="own-review" data-status={status} aria-label={`Review of ${review.title}`}>
      <details className="review-body" open={open}>
        <summary className="review-head">
          {status === 'running' && <Spinner size={12} />}
          <b role="status">{review.plain ? 'Report' : 'Review'}: {STATUS_WORDS[status]}</b>
          <span className="own-review-title">{review.title}</span>
          <span className="spacer" />
          <span>{relTime(review.createdAt)}</span>
        </summary>
        {review.outdated && <div className="review-warns" data-testid="own-review-outdated">{review.outdated}</div>}
        <div>On {review.runs}</div>
        {review.axes.map(({ axis, id, why }) => {
          const round = review.rounds.find((entry) => entry.id === id);
          return (
            <section key={axis} className="review-axis" data-status={round?.status ?? 'none'} aria-label={AXIS_WORDS[axis]}>
              <div className="review-axis-head"><b>{AXIS_WORDS[axis]}</b>: {round ? STATUS_WORDS[round.status] : 'Not reviewed'}</div>
              {why && <div>{why}</div>}
              {round && <Round round={round} earlier={false} about={about} />}
            </section>
          );
        })}
        {review.files && <details><summary>{many(review.files.length, 'file')}, as reviewed</summary><ul>{review.files.map(({ path, sha256 }) => <li key={path}><span className="mono">{path}</span> {sha256 ? <span className="mono" title={sha256}>sha256 {sha256.slice(0, 12)}…</span> : 'deleted'}</li>)}</ul></details>}
        <Left out={review.leftOut} />
      </details>
      <div className="bot-card-actions">
        {live && <Button size="sm" disabled={busy} onClick={() => act(() => invoke('bots:ownReviewAction', { id: review.id, action: 'stop' }))}>Stop review</Button>}
        {!live && findings > 0 && <Button size="sm" disabled={busy || sent} title="Sends them as a message of yours. Nothing goes there by itself." onClick={() => act(async () => { await invoke('sessions:send', { id: review.sessionId, input: { text: findingsMessage(review) } }); setSent(true); })}>{sent ? 'Sent to the session' : 'Send findings to the session'}</Button>}
        {!live && <Button size="sm" variant="ghost" onClick={() => act(async () => { await navigator.clipboard.writeText(reportText(review)); useStore.getState().toast('Report copied', 'success'); })}>Copy report</Button>}
        {review.rounds.filter(({ sessionId }) => known.some(({ id }) => id === sessionId)).map(({ id, axis, sessionId = '' }, _at, all) => <Button key={id} size="sm" variant="ghost" onClick={() => void useStore.getState().setActive(sessionId).catch(toastError)}>Open {all.length > 1 ? `${AXIS_WORDS[axis]} ` : ''}reviewer</Button>)}
        {card && !live && <Button size="sm" variant="ghost" disabled={busy} onClick={() => act(() => invoke('bots:ownReviewAction', { id: review.id, action: 'hide' }))}>Put away</Button>}
      </div>
    </section>
  );
}

const useOwn = (session: SessionMeta): OwnReview[] => (useBots((s) => s.ownReviews) ?? NONE).filter(({ sessionId }) => sessionId === session.id);

/** In the Changes panel: the way to a review, and every result of this session, newest first. */
export function OwnReviews({ session }: { session: SessionMeta }) {
  const reviews = useOwn(session).toReversed();
  const version = useStore((s) => s.changesVersion);
  const [asking, setAsking] = useState(false);
  const any = reviews.length > 0;
  // What was reviewed can change without the app hearing of it, in an editor for one.
  useEffect(() => {
    if (!any || !canUseBots()) return;
    const look = () => void invoke('bots:ownReviewAction', { id: session.id, action: 'look' }).catch(toastError);
    look();
    window.addEventListener('focus', look);
    return () => window.removeEventListener('focus', look);
  }, [session.id, version, any]);
  if (session.bot || session.archived || !canUseBots()) return null;
  return (
    <div className="own-reviews" data-testid="own-reviews">
      <Button size="sm" title="Shows first what it costs and who gets the code" onClick={() => setAsking(true)}>Review this change…</Button>
      {reviews.map((review, at) => <Result key={review.id} review={review} open={at === 0} />)}
      {asking && <Dialog session={session} onClose={() => setAsking(false)} />}
    </div>
  );
}

/** In the session itself: the last review of its own change, until it is put away. */
export function OwnReviewCard({ session }: { session: SessionMeta }) {
  const last = useOwn(session).findLast(({ kind }) => kind === 'change');
  return last && !last.hidden ? <Result review={last} open={false} card /> : null;
}
