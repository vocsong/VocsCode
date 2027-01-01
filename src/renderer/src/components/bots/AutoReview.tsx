/** Reviews that start by themselves: the switch of a job on its card, those of projects and a bot in its settings, and what each costs first. */
import { useState, type ReactNode } from 'react';
import type { Bot, BotJob } from '@shared/bots';
import { HARNESS_BY_ID } from '@shared/harness-meta';
import { modelRefName } from '@shared/model-names';
import { BASE_LIMITS, criteriaOf, REVIEW_LIMITS } from '@shared/review';
import type { AutoMode, AutoQuote } from '@shared/review-auto';
import { invoke } from '../../api';
import { basename } from '../../format';
import { toastError, useStore } from '../../store';
import { useBots } from '../../store/bots';
import { askConfirm, Button, Field } from '../ui';

/** Everything the user agrees to, and nothing is switched on while they read it. */
function Terms({ quote, repair, onRepair, onCriteria }: { quote: AutoQuote; repair: boolean; onRepair: (on: boolean) => void; onCriteria: (criteria: string[]) => void }) {
  const [text, setText] = useState((quote.criteria ?? []).join('\n'));
  const { runs, criteria, suggested, used } = quote;
  return (
    <div className="review-costs" data-testid="auto-terms">
      <ul>
        <li><b>Up to {REVIEW_LIMITS.planned} extra sessions per job, {REVIEW_LIMITS.sessions} at most.</b> Usually 1 or 2.{used !== undefined && ` ${used} used so far.`}</li>
        {runs.map(({ bots, harness, model, effort, sendsTo, held }) => (
          <li key={`${bots.join()}${harness}${sendsTo}`} data-testid="auto-run">
            {held ? <>{bots.join(', ')}: not reviewed. {held}</> : <>Code and task go to <b>{sendsTo}</b>. {bots.join(', ')}: {HARNESS_BY_ID[harness].name}, {model ? modelRefName(model) : 'its own default model'}{effort && `, ${effort} effort`}.</>}
          </li>
        ))}
        <li><b>It uses your subscription or API bill.</b> How much isn’t known beforehand.</li>
        <li><b>It never merges</b>, pushes or marks ready.</li>
      </ul>
      <details>
        <summary>More details</summary>
        <ul>
          <li>When a job says that its commit is ready, a fresh session reads a copy of it, without asking you again. It can’t change or run anything. More commits don’t raise the number of sessions.</li>
          <li>If the reviewer and the builder still disagree, or a suspicion keeps the review from an answer, one more fresh session looks into it before you are asked, at most once per job. It is one of these sessions, and it only reads as well.</li>
          <li>It begins with the next commit a job hands over. A job that is at work learns of it with its next message.</li>
          <li>If the harness, provider, address or proxy changes, automatic reviews wait until you agree again. If only the model changes, they go on and the card shows it.</li>
          <li>A review is advice and no permission to merge. While one runs, nothing of the job is merged. If findings are left or it gave no answer, you are asked before a merge. If the target branch moves in a way that matters, it is done again first, at most {BASE_LIMITS.redone} times by itself.</li>
          <li>Required checks and independent verification stay open until they are done.</li>
          {!criteria && <li>Standards looks for defects and broken project rules. Spec only runs for a job whose criteria you confirmed on its card.</li>}
        </ul>
      </details>
      {criteria && <Field label="Your criteria, one per line" hint={suggested ? 'Only taken from the job’s task. Change what doesn’t fit: switching this on confirms them, and Spec checks each.' : 'Spec checks each of them. Without any, only Standards runs.'}>
        <textarea rows={Math.min(6, Math.max(3, criteria.length + 1))} value={text} placeholder="What has to be true for you when this is done" onChange={(e) => { setText(e.target.value); onCriteria(criteriaOf(e.target.value)); }} />
      </Field>}
      <label className="review-repair"><input type="checkbox" defaultChecked={repair} onChange={(e) => onRepair(e.target.checked)} /><span>Also let the builder repair what is found, once per job and all together, and have it rechecked. This also uses the builder’s session.</span></label>
    </div>
  );
}

/** Shows what it means and switches it on if the user agrees. Undefined: they didn’t. Centred, so that its buttons stay in the window when it unfolds. */
async function switchOn(scope: 'project' | 'job', key: string, name: string, repairs = false): Promise<string | undefined> {
  const quote = await invoke('bots:autoQuote', { scope, key });
  if (quote.held) throw new Error(quote.held);
  let repair = repairs;
  let criteria = quote.criteria;
  const body = <Terms quote={quote} repair={repairs} onRepair={(on) => { repair = on; }} onCriteria={(next) => { criteria = next; }} />;
  if (!await askConfirm({ title: scope === 'job' ? `Review “${name}” by itself?` : `Review jobs in ${name} by themselves?`, confirmLabel: 'Switch on', body })) return undefined;
  return (await invoke('bots:auto', { scope, key, mode: repair ? 'repair' : 'review', agreement: quote.agreement, investigates: true, ...(scope === 'job' && criteria ? { criteria } : {}) })).message;
}

/** The button for the card's own row, and what is said under it once anything was ever switched. */
export function useAutoReview(job: BotJob, busy: boolean, open: boolean, run: (work: () => Promise<string | undefined>) => Promise<void>): { button: ReactNode; line: ReactNode } {
  const view = useBots((s) => s.autoReviews);
  const now = view?.jobs.find(({ jobId }) => jobId === job.id);
  if (job.ended || job.plain) return { button: null, line: null };
  const on = !!now && now.mode !== 'off';
  const button = open && (on
    ? <Button size="sm" variant="ghost" disabled={busy} title="Takes effect at once, also for a review that waits or runs" onClick={() => void run(async () => (await invoke('bots:auto', { scope: 'job', key: job.id, mode: 'off' })).message)}>Stop automatic reviews</Button>
    : <Button size="sm" variant="ghost" disabled={busy} title="Shows what it costs first" onClick={() => void run(() => switchOn('job', job.id, job.title))}>Review automatically</Button>);
  const decided = now && now.from !== 'none';
  return {
    button,
    line: now && (decided || now.note) ? (
      <div className="auto-review" data-testid="auto-review" data-mode={now.mode}>
        <b>{on ? `Automatic reviews on${now.mode === 'repair' ? ', with one repair' : ''}` : 'Automatic reviews off'}</b>
        <span>{on ? now.waiting ? 'Its commit is handed over and waits for its review.' : `Set for this ${now.from === 'job' ? 'job' : 'project'}.` : now.why}{on && now.mode === 'review' && now.from === 'bot' && ` ${now.why}`}</span>
        {now.note && now.note !== now.why && <span className="review-warns" data-testid="auto-note">{now.note}</span>}
      </div>
    ) : null
  };
}

/** For each project, and how far this bot goes along. Saved at once, unlike the rest of the form. */
export function AutoReviews({ roots, bot }: { roots: readonly string[]; bot?: Bot }) {
  const view = useBots((s) => s.autoReviews);
  const problem = useBots((s) => s.reviewProblem) ?? view?.problem;
  const [busy, setBusy] = useState(false);
  if (!roots.length) return null;
  const act = async (work: () => Promise<string | undefined>) => {
    setBusy(true);
    try { const said = await work(); if (said) useStore.getState().toast(said, 'success'); } catch (error) { toastError(error); } finally { setBusy(false); }
  };
  const pick = (root: string, now: AutoMode, next: AutoMode) => void act(async () => {
    const less = next === 'off' || now === 'repair' && next === 'review';
    return less ? (await invoke('bots:auto', { scope: 'project', key: root, mode: next })).message : switchOn('project', root, basename(root), next === 'repair');
  });
  return (
    <div className="field wide" data-testid="auto-reviews">
      <span className="field-label">Automatic reviews</span>
      {problem && <div className="callout warn" role="alert">{problem}</div>}
      <div className="bot-pull-requests">{roots.map((root) => {
        const own = view?.projects.find((entry) => entry.root === root);
        const mode = own?.mode ?? 'off';
        return (
          <div key={root} className="bot-pull-request">
            <label title={root}><span>{basename(root)}</span>
              <select aria-label={`Automatic reviews in ${basename(root)}`} value={mode} disabled={busy || !!problem} onChange={(e) => pick(root, mode, e.target.value as AutoMode)}>
                <option value="off">Off</option>
                <option value="review">Review each job’s commit</option>
                <option value="repair">Review, and repair once</option>
              </select>
            </label>
            {mode !== 'off' && !!own?.sendsTo.length && <div className="field-hint">Code goes to {own.sendsTo.join(', ')}.</div>}
          </div>
        );
      })}</div>
      {bot && <div className="bot-pull-request"><label><span>For {bot.name}</span>
        <select aria-label={`Automatic reviews for ${bot.name}`} value={view?.bots.find(({ id }) => id === bot.id)?.mode ?? 'repair'} disabled={busy || !!problem}
          onChange={(e) => { const mode = e.target.value as AutoMode; void act(async () => (await invoke('bots:auto', { scope: 'bot', key: bot.id, mode })).message); }}>
          <option value="repair">As the project says</option>
          <option value="review">Never repair by itself</option>
          <option value="off">Never review by itself</option>
        </select>
      </label></div>}
      <span className="field-hint">Saved at once. The project counts for all bots, a bot can only take away from it, and a job’s card decides for that one job. You see what it costs before anything is switched on.</span>
    </div>
  );
}
