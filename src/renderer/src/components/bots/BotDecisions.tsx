/** Everything that waits for the user in a bot's chat, in one place above the message box: its questions, merges and questions of its jobs. */
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { BOT_LIMITS, optionEffect, type BotDecision, type BotDecisionOption } from '../../../../shared/bots';
import type { SessionMeta } from '../../../../shared/types';
import { invoke } from '../../api';
import { toastError, useStore } from '../../store';
import { chatBotId, useBots, useWaiting } from '../../store/bots';
import { MergeRequestCard } from '../transcript/MergeRequestCard';
import { Button, Icon } from '../ui';
import './bots.css';

const useJobTitle = (id: string | undefined) => useBots((s) => s.jobs.find((entry) => entry.id === id)?.title);

/** Its whole effect, as the app will allow it. */
function OptionText({ id, option, recommended, about }: { id: string; option: BotDecisionOption; recommended: boolean; about: string | undefined }) {
  const effect = optionEffect(option, about);
  return (
    <span className="bot-option-text">
      <span className="bot-option-label"><strong id={`${id}-label`}>{option.label}</strong>{recommended && <span className="bot-pill" id={`${id}-pick`}>Recommended</span>}</span>
      <span id={`${id}-does`}>{option.does}{effect && <span className="bot-option-effect">{effect}</span>}</span>
    </span>
  );
}

function OpenDecision({ decision: { id, jobId, question, why, options, recommended, many } }: { decision: BotDecision }) {
  const about = useJobTitle(jobId);
  const name = useId();
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<number[]>([]);
  const [words, setWords] = useState('');
  const own = words.trim();
  // It goes away once the app has saved the answer, so it stays locked until then.
  const reply = (answer?: { chosen: number[]; words?: string }) => {
    setBusy(true);
    void invoke('bots:decision', { id, ...(answer ? { answer } : {}) }).catch((error: unknown) => { setBusy(false); toastError(error); });
  };
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (!busy && (own || picked.length)) reply({ chosen: picked, ...(own ? { words: own } : {}) });
  };
  const text = (index: number, option: BotDecisionOption) => ({
    'aria-labelledby': `${name}-${index}-label${index === recommended ? ` ${name}-${index}-pick` : ''}`, 'aria-describedby': `${name}-${index}-does`,
    children: <OptionText id={`${name}-${index}`} option={option} recommended={index === recommended} about={about} />
  });
  return (
    <li data-testid="bot-decision" data-decision-id={id}>
      <form className="bot-decision" aria-labelledby={`${name}-question`} onSubmit={send}>
        <strong id={`${name}-question`}>{question}</strong>
        <span className="bot-card-detail">{about && `About “${about}”. `}{why}</span>
        <div className="bot-options">
          {options.map((option, index) => {
            const { children, ...named } = text(index, option);
            return many ? (
              <label key={option.label} className="bot-option">
                <input type="checkbox" {...named} disabled={busy} checked={picked.includes(index)} onChange={(e) => setPicked(e.target.checked ? [...picked, index].sort((a, b) => a - b) : picked.filter((entry) => entry !== index))} />
                {children}
              </label>
            ) : <button key={option.label} type="button" className="bot-option" {...named} disabled={busy} onClick={() => reply({ chosen: [index] })}>{children}</button>;
          })}
        </div>
        <div className="bot-decision-foot">
          <input type="text" aria-label="Other answer" placeholder={many ? 'Other, or something to add' : 'Other: write your own answer'} maxLength={BOT_LIMITS.words} value={words} disabled={busy} onChange={(e) => setWords(e.target.value)} />
          <Button size="sm" variant={own || picked.length ? 'primary' : 'default'} type="submit" disabled={busy || !own && !picked.length}>Send</Button>
          <Button size="sm" variant="ghost" disabled={busy} title="Answers nothing. The bot leaves it undecided." onClick={() => reply()}>Dismiss</Button>
        </div>
      </form>
    </li>
  );
}

export function BotDecisions({ session }: { session: SessionMeta }) {
  const waiting = useWaiting(session);
  const [expanded, setExpanded] = useState(true);
  const count = waiting.length;
  const before = useRef(count);
  const place = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLButtonElement>(null);
  // The button that was pressed went away with its card, so the keyboard goes on from here.
  useEffect(() => {
    if (count < before.current && document.activeElement === document.body) (head.current ?? place.current?.parentElement?.querySelector<HTMLElement>('.composer textarea'))?.focus();
    before.current = count;
  }, [count]);
  if (!chatBotId(session)) return null;
  const line = `${count} ${count === 1 ? 'decision waits' : 'decisions wait'} for you`;
  return (
    <div ref={place} className="bot-decisions" data-empty={!count || undefined}>
      <span className="bot-status-spoken" role="status">{count ? line : ''}</span>
      {count > 0 && (
        <section className="ongoing-strip ongoing-jobs" data-needs={count} aria-label="Waits for you" data-testid="bot-decisions">
          <button ref={head} type="button" className="bot-jobs-head" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            <Icon name="alert" size={12} /><span className="bot-jobs-needs">{line}</span><span className="spacer" /><Icon name={expanded ? 'chevron' : 'chevronRight'} size={12} />
          </button>
          {/* Hidden, not gone: what was typed or picked stays. */}
          <ul hidden={!expanded}>
            {waiting.map((entry) => entry.kind === 'decision' ? <OpenDecision key={entry.decision.id} decision={entry.decision} />
              : entry.kind === 'merge' ? <li key={entry.itemId} data-testid="bot-decision-merge"><MergeRequestCard sessionId={session.id} itemId={entry.itemId} request={entry.card} /></li>
              : <li key={entry.session.id} data-testid="bot-decision-job"><div className="bot-decision bot-decision-job">
                  <span><strong>{entry.job.title}</strong><span className="bot-card-detail">Its session has a question for you.</span></span>
                  <Button size="sm" variant="primary" onClick={() => void useStore.getState().setActive(entry.session.id)}>Open session</Button>
                </div></li>)}
          </ul>
        </section>
      )}
    </div>
  );
}

const SETTLED = { open: 'Waits for you', answered: 'Answered', dismissed: 'Dismissed', withdrawn: 'Taken back', replaced: 'Asked again', over: 'No longer needed' } as const;

/** Its place in the conversation, where the question came up. The buttons are above the message box. */
export function DecisionCard({ id, text }: { id: string; text: string }) {
  const decision = useBots((s) => s.decisions?.find((entry) => entry.id === id));
  if (!decision) return <div className="info-line info-info"><span>{text}</span></div>;
  const { question, state, answer, options } = decision;
  const said = [...(answer?.chosen ?? []).flatMap((index) => options[index]?.label ?? []).map((label) => `You chose “${label}”.`), ...(answer?.words ? [`You wrote: ${answer.words}`] : [])].join(' ');
  return (
    <article className="bot-card" data-testid="bot-decision-card" aria-label={`Question: ${question}`}>
      <div className="bot-card-head">
        <span className="bot-card-title" title={question}>{question}</span>
        <span className="bot-pill" data-status={state === 'open' ? 'needs-you' : undefined}>{SETTLED[state]}</span>
      </div>
      <div className="bot-card-detail">{state === 'open' ? 'Answer it above the message box.' : said || decision.why}</div>
    </article>
  );
}
