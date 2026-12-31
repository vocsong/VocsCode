/**
 * What is held back when the saved bots had to be loaded from their last good copy. Whatever happened after that copy
 * is unknown: a message may have been sent since, a job ended or its merge refused. So nothing goes on by itself here.
 */
import { span } from '../../shared/bot-activity';
import type { BotJob } from '../../shared/bots';
import { clockTime } from '../../shared/usage-limit';
import { holdsWork } from './cleanup';
import { newId } from './context';
import type { BotEvent, BotState } from './store';
import { expiry } from './worktrees';

const OLD = 'This is from before the saved bots were damaged, and you may have dealt with it since. Check first, and repeat nothing.';

/** Every open job stands as if it had been stopped, and says what it still had to be told. */
function holdJob(job: BotJob, now: number): string {
  // Nobody knows whether the user still wants that removed, or whether what is there now is what they saw.
  delete job.discard;
  delete job.agreed;
  if (job.ended) {
    // The branch may have moved since, and nothing goes on by itself.
    if (job.sync && job.sync.state !== 'done') delete job.sync;
    // One that keeps its work does so until the user says otherwise.
    if (job.cleanup && job.cleanup.state !== 'done' && !(job.cleanup.state === 'blocked' && holdsWork(job.cleanup.why))) {
      job.cleanup = { state: 'blocked', why: 'files', reason: 'Its clean-up was loaded from an older copy, so it did not go on by itself. Choose whether to keep or remove what it still has.', at: now };
    }
    return '';
  }
  const waiting = [...Object.values(job.briefs ?? {}), ...(job.outbox ?? []).map(({ text }) => text)];
  const begun = job.sessionIds.length > 0 && !Object.keys(job.briefs ?? {}).length;
  const before = [
    ...(job.paused ? ['A usage limit had stopped it partway.'] : []),
    ...(job.mergeRequest ? ['You had asked to merge it. That was taken back.'] : []),
    ...(job.attention ? [`Its card said: ${job.attention.text}`] : []),
    ...(waiting.length ? [`This was still to be sent to it, and may have been sent since:\n${waiting.join('\n---\n')}`] : [])
  ];
  delete job.briefs;
  delete job.outbox;
  delete job.paused;
  delete job.mergeRequest;
  delete job.background;
  delete job.stalls;
  job.mayMerge = false;
  // It may have been told to keep a build since, which its clean-up would otherwise take.
  job.kept = true;
  // One that never began has nothing to stop, and saying so would hide that it needs the user.
  if (begun) job.halted = job.stopped = true;
  job.attention = { kind: begun ? 'limit' : 'start', at: now, text: begun ? 'This was loaded from an older copy, so it is on hold. It may have gone on or ended since.' : 'This was loaded from an older copy, so it did not start by itself. It may have started or ended since.' };
  return before.join('\n');
}

/** `savedAt`: when the state in the copy was saved. */
export function holdOldState(old: BotState, savedAt: number, now: number): BotState {
  const state = structuredClone(old);
  const age = span(now - savedAt);
  const when = `${clockTime(savedAt, now)}, ${age ? `${age} old` : 'less than a minute old'}`;
  const news: BotEvent[] = [];
  const say = (event: Omit<BotEvent, 'id' | 'at' | 'quiet'>) => news.push({ ...event, id: newId('ev'), quiet: true, at: now });
  for (const bot of state.bots) {
    bot.restored = true;
    bot.merge = 'ask';
    say({ botId: bot.id, key: 'restored', title: 'Loaded from an older copy', text: `The saved bots were damaged, so Vocs Code loaded a copy (${when}). Jobs, messages, decisions and memories from after that may be missing. Every open job is on hold and asks before it merges. Look at the real state of a job, its commits and its pull request, before you carry it on or start anything, and ask the user where you can’t tell.` });
  }
  for (const job of state.jobs) {
    const before = holdJob(job, now);
    if (before) say({ botId: job.botId, jobId: job.id, key: `restored:${job.id}`, title: `${job.id} · ${job.title}`, text: before });
  }
  for (const { botId, jobId, item, text } of state.unread) {
    say({ botId, ...(jobId ? { jobId } : {}), key: `unread:${item}`, title: 'A message from the user', text: `${OLD}\nThe user wrote this ${jobId ? 'to the job' : 'to you'}:\n${text}` });
  }
  state.unread = [];
  // Whether the user has answered one since is unknown, and an old answer allows nothing any more.
  for (const decision of state.decisions) {
    if (decision.state !== 'open') continue;
    decision.state = 'withdrawn';
    say({ botId: decision.botId, key: `restored:${decision.id}`, title: 'A question to the user', text: `${OLD}\nThis waited for the user, and was taken back: ${decision.question}` });
  }
  // Those a finished turn was given are still found in the transcript, and go.
  const told = state.events.map(({ owed: _, answers: _answers, ...event }): BotEvent => ({ ...event, quiet: true, text: `${OLD}\n${event.text}` }));
  state.events = [...news, ...told];
  // It may have been extended since, and what goes with it can't be brought back.
  for (const point of state.restore) point.expiresAt = Math.max(point.expiresAt, expiry(now));
  state.notice = `Your saved bots were damaged, so Vocs Code loaded the last good copy (${when}). Newer changes may be missing. Open jobs are on hold, and every bot asks before it merges. Write to a bot to carry on. The damaged file was kept.`;
  return state;
}
