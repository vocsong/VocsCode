/** A job's reviews on its card: what one costs before it starts, what came of it, and what the pull request still lacks. */
import { useState, type ReactNode } from 'react';
import { limitText } from '@shared/bot-limits';
import { mergesItself, type BotJob, type BotJobStatus } from '@shared/bots';
import { HARNESS_BY_ID } from '@shared/harness-meta';
import { modelRefName } from '@shared/model-names';
import { AXIS_WORDS, axesOf, criteriaOf, currentRounds, INDEPENDENCE_WORDS, isAnswered, isLiveReview, missingForPullRequest, overallStatus, REVIEW_LIMITS, STATUS_WORDS, type JobReview, type JobReviewRound, type ReviewQuote } from '@shared/review';
import { invoke } from '../../api';
import { toastError, useStore } from '../../store';
import { useBots } from '../../store/bots';
import { askConfirm, Button, Field, Icon, Spinner } from '../ui';
import { useAutoReview } from './AutoReview';

const NOT_NOW: readonly BotJobStatus[] = ['queued', 'working', 'background', 'paused', 'cleaning'];
const CLASS_WORDS = { defect: 'Defect', criterion: 'Broken rule', suspicion: 'Suspicion', taste: 'Taste', 'missing-proof': 'Proof missing', policy: 'Policy question' } as const;
const RESULT_WORDS = { pass: 'Met', fail: 'Not met', unclear: 'Unclear' } as const;
const PROOF_WORDS = { confirmed: 'Confirmed', 'not-failing': 'Not confirmed', unseen: 'Unconfirmed' } as const;
const ANSWER_WORDS = { fixed: 'fixed', 'not-confirmed': 'not confirmed', disputed: 'disputed' } as const;
const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const short = (sha: string) => sha.slice(0, 8);

/** What the user agrees to. Nothing has started when they read it. */
function Costs({ quote, onRepair, onCriteria }: { quote: ReviewQuote; onRepair: (on: boolean) => void; onCriteria: (criteria: string[]) => void }) {
  const [text, setText] = useState(quote.criteria.join('\n'));
  const harness = HARNESS_BY_ID[quote.harness].name;
  const axes = axesOf(quote, criteriaOf(text));
  const over = axes.length - quote.sessions.most;
  return (
    <div className="review-costs" data-testid="review-costs">
      <Field label="Your criteria, one per line" hint={quote.suggested ? 'Taken from the job’s task. Change what doesn’t fit. Spec checks each of them.' : 'Spec checks each of them. Without any, only Standards runs.'}>
        <textarea rows={Math.min(8, Math.max(3, quote.criteria.length + 1))} value={text} placeholder="What has to be true for you when this is done" onChange={(e) => { setText(e.target.value); onCriteria(criteriaOf(e.target.value)); }} />
      </Field>
      <p>{axes.length > 1 ? 'Each time a fresh session' : 'A fresh session'} reads commit <span className="mono">{short(quote.head ?? '')}</span>, as compared with {quote.target}, in a copy of its own. It can’t change or run anything.</p>
      <ul>
        <li>{axes.length === 0
          ? <b>Nothing is left to check on this commit. Change the criteria to have Spec look again.</b>
          : <><b>{many(axes.length, 'extra session')}</b> now: {axes.includes('standards') && 'Standards looks for defects and broken project rules'}{axes.length > 1 && ', then '}{axes.includes('spec') && 'Spec checks your criteria'}.{axes.length > 1 && ' Neither sees what the other found.'}{!quote.standards && ' Standards has reviewed this commit already.'}</>}</li>
        {quote.again?.map((why) => <li key={why} data-testid="review-again">{why}</li>)}
        <li>At most {REVIEW_LIMITS.planned} sessions are planned for a job, a recheck after a repair included, and {REVIEW_LIMITS.sessions} is the limit. {quote.used} used so far.</li>
        {over > 0 && <li className="review-warns" data-testid="review-over"><b>This goes past the limit.</b> Starting it allows {over} more for this job, this once.</li>}
        <li>{harness}, {quote.model ? modelRefName(quote.model) : `${harness}’s own default model`}{quote.effort && `, ${quote.effort} effort`}, as for the job. It counts toward your subscription or API bill; how much isn’t known beforehand.</li>
        <li>The commit’s files and the job’s task go to {quote.sendsTo}.</li>
        <li>It is advice and no permission to merge. While it runs, nothing of this job is merged.</li>
      </ul>
      {quote.repairable && <label className="review-repair"><input type="checkbox" onChange={(e) => onRepair(e.target.checked)} /><span>Let the builder repair what is found, once and all together, and recheck it. This also uses the builder’s session.</span></label>}
    </div>
  );
}

function Finding({ axis, finding: { ref, classification, fails, impact, location, expected, observed, proof, answer } }: { axis: JobReviewRound['axis']; finding: JobReviewRound['findings'][number] }) {
  return (
    <li data-testid="review-finding">
      <details>
        <summary><span className="review-class">{axis === 'spec' && classification === 'criterion' ? 'Criterion not met' : CLASS_WORDS[classification]}</span> <span>{impact}</span></summary>
        <div className="mono">{ref} · {location}{fails && ` · ${fails.join(', ')}`}</div>
        <div>Expected: {expected}</div>
        <div>Observed: {observed}</div>
        {proof?.changedTest && <><div>Described test:</div><pre>{proof.changedTest.described}</pre><div>The builder’s test:</div><pre>{proof.changedTest.actual || '(none)'}</pre></>}
        {proof?.run && <><div className="mono">{proof.run.command}</div><pre>{proof.run.output}</pre></>}
        {proof?.passed && <><div className="mono">{proof.passed.command}</div><pre>{proof.passed.output}</pre></>}
      </details>
      {proof && <div className="review-proof" data-state={proof.state}>{PROOF_WORDS[proof.state]}. {proof.detail}</div>}
      {proof?.state === 'confirmed' && <div>Seen in the builder’s session, not run by the app.</div>}
      {answer && <div>The builder says: {ANSWER_WORDS[answer.said]}{answer.reason && `, ${answer.reason}`}</div>}
    </li>
  );
}

/** `about`: what was reviewed, where that is no commit. */
export function Round({ round, earlier, about }: { round: JobReviewRound; earlier: boolean; about?: string | undefined }) {
  const { settings, findings } = round;
  const live = isLiveReview(round);
  const body = (
    <>
      <div>{[
        about ?? `Commit ${short(round.head)}`,
        settings && (live ? 'Fresh session' : `Fresh session · ${INDEPENDENCE_WORDS[round.independence ?? 'unknown']}`), 'Read-only'
      ].filter(Boolean).join(' · ')}</div>
      {settings && <div data-testid="review-model">{HARNESS_BY_ID[settings.harness].name} · {settings.reported?.model ?? (live ? 'model not reported yet' : 'model not reported')}{settings.asked.effort && ` · ${settings.asked.effort} effort asked`}</div>}
      {round.unverifiable && <div className="review-warns">Can’t be verified any more: its report is gone or was changed.</div>}
      {round.detail && <div>{round.detail}</div>}
      {!!round.criteria?.length && <ul className="review-criteria">{round.criteria.map(({ id, text, result, seen, evidence }) => (
        <li key={id} data-testid="review-criterion" data-result={result}>
          <details><summary><span className="review-class">{RESULT_WORDS[result]}</span> <span>{id}: {text}</span></summary><div>{seen}</div>{evidence.length > 0 && <div className="mono">{evidence.join(' · ')}</div>}</details>
        </li>
      ))}</ul>}
      {findings.length > 0 && <ul className="review-findings">{findings.map((finding) => <Finding key={finding.id} axis={round.axis} finding={finding} />)}</ul>}
      {!!round.limitations?.length && <details><summary>{many(round.limitations.length, 'limit')} of this review</summary><ul>{round.limitations.map((text) => <li key={text}>{text}</li>)}</ul></details>}
    </>
  );
  return earlier ? <details className="review-earlier"><summary>Round {round.round} · {AXIS_WORDS[round.axis]} · {STATUS_WORDS[round.status]}{findings.length > 0 && ` · ${many(findings.length, 'finding')}`}</summary>{body}</details> : body;
}

const REPAIRING = { waiting: 'The findings go to the builder next.', sent: 'The builder is on the findings.', held: 'Nothing goes to the builder by itself.', answered: 'The builder has answered.' } as const;

/** `open`: whether it starts unfolded. Above the composer there is room for the outcome only. */
function Shown({ job, review, busy, open, act }: { job: BotJob; review: JobReview; busy: boolean; open: boolean; act: (action: 'stop' | 'pause' | 'resume' | 'repair' | 'no-repair') => void }) {
  const bot = useBots((s) => s.bots.find((entry) => entry.id === job.botId));
  const last = review.rounds.at(-1);
  const now = currentRounds(review);
  const status = overallStatus(review);
  const known = useStore((s) => s.sessions);
  if (!last || !status) return null;
  const live = now.some(isLiveReview);
  const opens = now.filter(({ sessionId }) => known.some(({ id }) => id === sessionId));
  const { repairing } = review;
  const going = live || repairing?.state === 'waiting' || repairing?.state === 'sent';
  const limit = now.find((round) => round.limit)?.limit;
  const missing = job.ended || going ? [] : missingForPullRequest(job, review, !!bot && mergesItself(job, bot));
  const sendable = !job.ended && !live && last.round < REVIEW_LIMITS.rounds && !repairing && !review.outdated && now.some((round) => round.status === 'changes' && round.findings.some(({ actionable }) => actionable));
  const silent = now.filter((round) => !isAnswered(round)).map(({ axis }) => AXIS_WORDS[axis]);
  return (
    <section className="review-panel" data-testid="review-panel" data-status={status} aria-label={`Review of ${job.title}`}>
      <details className="review-body" open={open}>
        <summary className="review-head">
          {status === 'running' && <Spinner size={12} />}
          <b role="status">{last.round > 1 ? 'Recheck' : 'Review'}: {STATUS_WORDS[status]}{review.paused && ' · Paused'}</b>
          <span className="spacer" />
          <span>{review.used <= REVIEW_LIMITS.planned ? `${review.used} of ${REVIEW_LIMITS.planned} sessions` : `${review.used} sessions, ${review.most} at most`}</span>
          <Icon name="chevronRight" size={12} />
        </summary>
        {review.outdated && !live && <div className="review-warns">The job has newer commits. This result is about an older one.</div>}
        {review.axes.map(({ axis, id, why, base }) => {
          const round = now.find((entry) => entry.id === id);
          return (
            <section key={axis} className="review-axis" data-testid={`review-${axis}`} data-status={round?.status ?? 'none'} aria-label={AXIS_WORDS[axis]}>
              <div className="review-axis-head"><b>{AXIS_WORDS[axis]}</b>: {round ? STATUS_WORDS[round.status] : 'Not reviewed'}</div>
              {why && <div>{why}</div>}
              {base && <div data-testid="review-base">{base}</div>}
              {round && <Round round={round} earlier={false} />}
            </section>
          );
        })}
        {sendable && review.repair && silent.length > 0 && <div>Nothing was sent to the builder, because {silent.join(' and ')} gave no answer. Review it again, or send what was found.</div>}
        {repairing && <div data-testid="review-repairing">{REPAIRING[repairing.state]}{repairing.detail && ` ${repairing.detail}`}</div>}
        {review.rounds.filter((round) => !now.includes(round)).reverse().map((round) => <Round key={round.id} round={round} earlier />)}
        {missing.length > 0 && <div className="review-missing">Still missing for the pull request:<ul>{missing.map((text) => <li key={text}>{text}</li>)}</ul></div>}
      </details>
      {!job.ended && (review.paused
        ? <div className="review-paused" role="status" data-testid="review-paused">You paused this review. {status === 'running' ? 'The reviewer at work finishes, and nothing starts or is sent after it' : 'Nothing of it starts or is sent'} until you continue it. Meanwhile this job is not merged by itself.</div>
        : limit && <div className="review-paused" role="status" data-testid="review-limit">{limitText(limit).replace(/\.$/, '')}. It goes on in the same session, after your messages and other jobs.</div>)}
      <div className="bot-card-actions">
        {!job.ended && (review.paused
          ? <Button size="sm" disabled={busy} title="What waits starts or is sent now" onClick={() => act('resume')}>Continue review</Button>
          : going && <>
            {limit && <Button size="sm" disabled={busy} title="Tries right away, for example after you bought credits or switched account" onClick={() => act('resume')}>Continue now</Button>}
            <Button size="sm" variant="ghost" disabled={busy} title="A reviewer at work finishes. After that nothing starts or is sent until you continue, also after a restart" onClick={() => act('pause')}>Pause review</Button>
          </>)}
        {going && !job.ended && <Button size="sm" variant="ghost" disabled={busy} title="Ends it for good" onClick={() => act('stop')}>Stop review</Button>}
        {sendable && <Button size="sm" disabled={busy} title="The builder repairs them once, and the result is rechecked" onClick={() => act('repair')}>Send findings to the builder</Button>}
        {review.repair && live && last.round < REVIEW_LIMITS.rounds && <Button size="sm" variant="ghost" disabled={busy} onClick={() => act('no-repair')}>Don’t repair by itself</Button>}
        {opens.map(({ id, axis, sessionId = '' }) => <Button key={id} size="sm" variant="ghost" onClick={() => void useStore.getState().setActive(sessionId).catch(toastError)}>Open {opens.length > 1 ? `${AXIS_WORDS[axis]} ` : ''}reviewer</Button>)}
      </div>
    </section>
  );
}

/** The button for the card's own row, and what goes under it. `busy` and `run` are the card's. */
export function useReview(job: BotJob, status: BotJobStatus, busy: boolean, open: boolean, run: (work: () => Promise<string | undefined>) => Promise<void>): { button: ReactNode; panel: ReactNode } {
  const review = useBots((s) => s.reviews?.find((entry) => entry.jobId === job.id));
  // Ready to merge is a good moment for one. A job that asks something has to be answered first.
  const asks = useStore((s) => !!job.attention || s.sessions.some(({ id, status: at }) => at === 'awaiting' && job.sessionIds.includes(id)));
  const [held, setHeld] = useState<string>();
  const going = !!review?.rounds.some(isLiveReview) || review?.repairing?.state === 'waiting' || review?.repairing?.state === 'sent';
  const auto = useAutoReview(job, busy, open, run);
  const ask = (anchor: HTMLElement) => run(async () => {
    setHeld(undefined);
    const quote = await invoke('bots:reviewQuote', { id: job.id });
    if (quote.held && !quote.revisable || !quote.head) { setHeld(quote.held ?? 'There is no commit to review yet.'); return undefined; }
    let { criteria } = quote;
    let repair = false;
    if (!await askConfirm({ title: quote.round > 1 ? `Recheck “${job.title}”?` : `Review “${job.title}”?`, anchor, confirmLabel: 'Start review', body: <Costs quote={quote} onRepair={(on) => { repair = on; }} onCriteria={(next) => { criteria = next; }} /> })) return undefined;
    const needs = axesOf(quote, criteria).length;
    if (!needs) { setHeld('This commit has been reviewed already. Change the criteria to have Spec look again.'); return undefined; }
    return (await invoke('bots:review', { id: job.id, action: 'start', head: quote.head, agreement: quote.agreement, repair, criteria, ...(needs > quote.sessions.most ? { more: true } : {}) })).message;
  });
  return {
    button: <>
      {!job.ended && !job.plain && job.sessionIds.length > 0 && !going && !asks && !NOT_NOW.includes(status)
        && <Button size="sm" disabled={busy} title="Shows what it costs first" onClick={(e) => void ask(e.currentTarget)}>Review</Button>}
      {auto.button}
    </>,
    panel: <>
      {held && !going && !job.ended && <div className="review-held" role="status" data-testid="review-held">{held}</div>}
      {auto.line}
      {review && <Shown job={job} review={review} busy={busy} open={open} act={(action) => void run(async () => (await invoke('bots:review', { id: job.id, action })).message)} />}
    </>
  };
}
