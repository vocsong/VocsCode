/** A job's reviews on its card: what one costs before it starts, what came of it, and what the pull request still lacks. */
import { useState, type ReactNode } from 'react';
import { mergesItself, type BotJob, type BotJobStatus } from '../../../../shared/bots';
import { HARNESS_BY_ID } from '../../../../shared/harness-meta';
import { modelRefName } from '../../../../shared/model-names';
import { INDEPENDENCE_WORDS, isLiveReview, missingForPullRequest, REVIEW_LIMITS, STATUS_WORDS, type JobReview, type JobReviewRound, type ReviewQuote } from '../../../../shared/review';
import { invoke } from '../../api';
import { toastError, useStore } from '../../store';
import { useBots } from '../../store/bots';
import { askConfirm, Button, Icon, Spinner } from '../ui';

const NOT_NOW: readonly BotJobStatus[] = ['queued', 'working', 'background', 'paused', 'cleaning'];
const CLASS_WORDS = { defect: 'Defect', criterion: 'Broken rule', suspicion: 'Suspicion', taste: 'Taste', 'missing-proof': 'Proof missing', policy: 'Policy question' } as const;
const PROOF_WORDS = { confirmed: 'Confirmed', 'not-failing': 'Not confirmed', unseen: 'Unconfirmed' } as const;
const ANSWER_WORDS = { fixed: 'fixed', 'not-confirmed': 'not confirmed', disputed: 'disputed' } as const;
const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const short = (sha: string) => sha.slice(0, 8);

/** What the user agrees to. Nothing has started when they read it. */
function Costs({ quote, onRepair }: { quote: ReviewQuote; onRepair: (on: boolean) => void }) {
  const providers = useStore((s) => s.settings?.providers);
  const provider = quote.model && (quote.model.provider === 'anthropic' ? 'Anthropic' : providers?.find(({ id }) => id === quote.model?.provider)?.name ?? quote.model.provider);
  const harness = HARNESS_BY_ID[quote.harness].name;
  const may = quote.sessions.planned > 1;
  return (
    <div className="review-costs" data-testid="review-costs">
      <p>A fresh session reads commit <span className="mono">{short(quote.head ?? '')}</span>, as compared with {quote.target}, in a copy of its own. It can’t change or run anything.</p>
      <ul>
        <li><b>1 extra session</b>{may && <>, and 1 more if a repair is rechecked</>}. {quote.used} of {REVIEW_LIMITS.sessions} used for this job.</li>
        <li>{harness}, {quote.model ? modelRefName(quote.model) : `${harness}’s own default model`}{quote.effort && `, ${quote.effort} effort`}, as for the job. It counts toward your subscription or API bill; how much isn’t known beforehand.</li>
        <li>The commit’s files and the job’s task go to {provider ?? `the provider ${harness} is set up with`}.</li>
        <li>It is advice. Merging works as before.</li>
      </ul>
      {may && <label className="review-repair"><input type="checkbox" onChange={(e) => onRepair(e.target.checked)} /><span>Let the builder repair what is found, once, and recheck it. This also uses the builder’s session.</span></label>}
    </div>
  );
}

function Finding({ finding: { ref, classification, impact, location, expected, observed, proof, answer } }: { finding: JobReviewRound['findings'][number] }) {
  return (
    <li data-testid="review-finding">
      <details>
        <summary><span className="review-class">{CLASS_WORDS[classification]}</span> <span>{impact}</span></summary>
        <div className="mono">{ref} · {location}</div>
        <div>Expected: {expected}</div>
        <div>Observed: {observed}</div>
        {proof?.changedTest && <><div>Described test:</div><pre>{proof.changedTest.described}</pre><div>The builder’s test:</div><pre>{proof.changedTest.actual || '(none)'}</pre></>}
        {proof?.run && <><div className="mono">{proof.run.command}</div><pre>{proof.run.output}</pre></>}
        {proof?.passed && <><div className="mono">{proof.passed.command}</div><pre>{proof.passed.output}</pre></>}
      </details>
      {proof && <div className="review-proof" data-state={proof.state}>{PROOF_WORDS[proof.state]}. {proof.detail}</div>}
      {answer && <div>The builder says: {ANSWER_WORDS[answer.said]}{answer.reason && `, ${answer.reason}`}</div>}
    </li>
  );
}

function Round({ round, earlier }: { round: JobReviewRound; earlier: boolean }) {
  const { settings, findings } = round;
  const live = isLiveReview(round);
  const body = (
    <>
      <div>{[
        `Commit ${short(round.head)}`,
        settings && (live ? 'Fresh session' : `Fresh session · ${INDEPENDENCE_WORDS[round.independence ?? 'unknown']}`), 'Read-only'
      ].filter(Boolean).join(' · ')}</div>
      {settings && <div data-testid="review-model">{HARNESS_BY_ID[settings.harness].name} · {settings.reported?.model ?? (live ? 'model not reported yet' : 'model not reported')}{settings.asked.effort && ` · ${settings.asked.effort} effort asked`}</div>}
      {round.detail && <div>{round.detail}</div>}
      {findings.length > 0 && <ul className="review-findings">{findings.map((finding) => <Finding key={finding.id} finding={finding} />)}</ul>}
      {!!round.limitations?.length && <details><summary>{many(round.limitations.length, 'limit')} of this review</summary><ul>{round.limitations.map((text) => <li key={text}>{text}</li>)}</ul></details>}
    </>
  );
  return earlier ? <details className="review-earlier"><summary>Round {round.round} · {STATUS_WORDS[round.status]}{findings.length > 0 && ` · ${many(findings.length, 'finding')}`}</summary>{body}</details> : body;
}

const REPAIRING = { waiting: 'The findings go to the builder next.', sent: 'The builder is on the findings.', held: 'Nothing goes to the builder by itself.', answered: 'The builder has answered.' } as const;

/** `open`: whether it starts unfolded. Above the composer there is room for the outcome only. */
function Shown({ job, review, busy, open, act }: { job: BotJob; review: JobReview; busy: boolean; open: boolean; act: (action: 'stop' | 'repair' | 'no-repair') => void }) {
  const bot = useBots((s) => s.bots.find((entry) => entry.id === job.botId));
  const last = review.rounds.at(-1);
  const opens = useStore((s) => s.sessions.some((session) => session.id === last?.sessionId));
  if (!last) return null;
  const live = isLiveReview(last);
  const { repairing } = review;
  const going = live || repairing?.state === 'waiting' || repairing?.state === 'sent';
  const missing = job.ended || going ? [] : missingForPullRequest(job, review, !!bot && mergesItself(job, bot));
  const sendable = !job.ended && last.status === 'changes' && last.round < REVIEW_LIMITS.rounds && !repairing && !review.outdated && last.findings.some(({ actionable }) => actionable);
  return (
    <section className="review-panel" data-testid="review-panel" data-status={last.status} aria-label={`Review of ${job.title}`}>
      <details className="review-body" open={open}>
        <summary className="review-head">
          {last.status === 'running' && <Spinner size={12} />}
          <b role="status">{last.round > 1 ? 'Recheck' : 'Review'}: {STATUS_WORDS[last.status]}</b>
          <span className="spacer" />
          <span>{review.used} of {review.most} sessions</span>
          <Icon name="chevronRight" size={12} />
        </summary>
        {review.outdated && !live && <div className="review-warns">The job has newer commits. This result is about an older one.</div>}
        <Round round={last} earlier={false} />
        {repairing && <div data-testid="review-repairing">{REPAIRING[repairing.state]}{repairing.detail && ` ${repairing.detail}`}</div>}
        {review.rounds.slice(0, -1).reverse().map((round) => <Round key={round.id} round={round} earlier />)}
        {missing.length > 0 && <div className="review-missing">Still missing for the pull request:<ul>{missing.map((text) => <li key={text}>{text}</li>)}</ul></div>}
      </details>
      <div className="bot-card-actions">
        {going && !job.ended && <Button size="sm" variant="ghost" disabled={busy} onClick={() => act('stop')}>Stop review</Button>}
        {sendable && <Button size="sm" disabled={busy} title="The builder repairs them once, and the result is rechecked" onClick={() => act('repair')}>Send findings to the builder</Button>}
        {review.repair && live && last.round < REVIEW_LIMITS.rounds && <Button size="sm" variant="ghost" disabled={busy} onClick={() => act('no-repair')}>Don’t repair by itself</Button>}
        {opens && last.sessionId && <Button size="sm" variant="ghost" onClick={() => void useStore.getState().setActive(last.sessionId ?? '').catch(toastError)}>Open reviewer</Button>}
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
  const last = review?.rounds.at(-1);
  const going = !!last && isLiveReview(last) || review?.repairing?.state === 'waiting' || review?.repairing?.state === 'sent';
  const ask = (anchor: HTMLElement) => run(async () => {
    setHeld(undefined);
    const quote = await invoke('bots:reviewQuote', { id: job.id });
    if (quote.held || !quote.head) { setHeld(quote.held ?? 'There is no commit to review yet.'); return undefined; }
    let repair = false;
    if (!await askConfirm({ title: quote.round > 1 ? `Recheck “${job.title}”?` : `Review “${job.title}”?`, anchor, confirmLabel: 'Start review', body: <Costs quote={quote} onRepair={(on) => { repair = on; }} /> })) return undefined;
    return (await invoke('bots:review', { id: job.id, action: 'start', head: quote.head, repair })).message;
  });
  return {
    button: !job.ended && !job.plain && job.sessionIds.length > 0 && !going && !asks && !NOT_NOW.includes(status)
      && <Button size="sm" disabled={busy} title="Shows what it costs first" onClick={(e) => void ask(e.currentTarget)}>Review</Button>,
    panel: <>
      {held && !going && !job.ended && <div className="review-held" role="status" data-testid="review-held">{held}</div>}
      {review && <Shown job={job} review={review} busy={busy} open={open} act={(action) => void run(async () => (await invoke('bots:review', { id: job.id, action })).message)} />}
    </>
  };
}
