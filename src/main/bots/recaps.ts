import { jobStatus, type BotJob, type BotJobStatus } from '../../shared/bots';
import type { BotState } from './store';

/** Compare committed facts, not wake attempts. Never copy a prompt, report, review, error or tool output. */
function milestones(old: BotJob | undefined, job: BotJob): string[] {
  const lines: string[] = [];
  if (!old && !job.sessionIds.length) lines.push('Queued');
  if (job.sessionIds.length > (old?.sessionIds.length ?? 0)) lines.push(old?.sessionIds.length ? 'Added a session' : 'Started');
  if (old?.ended && !job.ended) lines.push('Reopened');
  if (job.stopped && !old?.stopped) lines.push('Stopped');
  if (old?.stopped && !job.stopped && !job.ended) lines.push('Resumed');
  if (job.hold && old?.hold?.at !== job.hold.at) lines.push('Put on hold');
  if (!!old?.paused !== !!job.paused && !job.ended) lines.push(job.paused ? 'Paused at usage limit' : 'Usage pause ended');
  if (job.autoTurns > (old?.autoTurns ?? 0)) lines.push('Follow-up sent');
  const pr = job.pr;
  const last = old?.pr;
  if (pr) {
    const changed = last?.url !== pr.url || last.state !== pr.state;
    if (changed) lines.push(`PR #${pr.number} ${pr.state}`);
    if (!changed && pr.head && last?.head !== pr.head) lines.push('New commits');
    if (pr.state === 'open' && (changed || pr.checks !== last?.checks || pr.head !== last?.head)) lines.push(`Checks: ${pr.checks}`);
  }
  if (job.mergeRequest?.cardId && old?.mergeRequest?.cardId !== job.mergeRequest.cardId) lines.push('Merge decision needed');
  if (old?.mergeRequest?.cardId && !job.mergeRequest?.cardId && pr?.state === 'open') lines.push('Merge request closed');
  if (job.attention && old?.attention?.at !== job.attention.at) lines.push(`Needs your input: ${job.attention.kind}`);
  if (old?.attention && !job.attention && !job.ended) lines.push('Attention request cleared');
  if (job.ended && old?.ended?.outcome !== job.ended.outcome) lines.push({ landed: 'Landed', finished: 'Finished', dropped: 'Dropped' }[job.ended.outcome]);
  if (job.cleanup && (job.cleanup.state !== old?.cleanup?.state || job.cleanup.calm !== old?.cleanup?.calm)) {
    lines.push({ pending: 'Cleanup pending', blocked: job.cleanup.calm ? 'Work kept' : 'Cleanup blocked — needs your input', done: 'Cleanup complete' }[job.cleanup.state]);
  }
  return lines;
}

/** Runs inside the same serialized write as the job change, before the wake queue can drain. */
export function collectRecaps(previous: BotState, draft: BotState): void {
  const jobs = new Map(previous.jobs.map((job) => [job.id, job]));
  const known = new Set(previous.events.map((event) => event.id));
  const news = draft.events.filter((event) => !known.has(event.id));
  for (const job of draft.jobs) {
    const sessionId = draft.bots.find((bot) => bot.id === job.botId)?.chatSessionId;
    if (!sessionId) continue;
    const old = jobs.get(job.id);
    const lines = milestones(old, job);
    let turnOver = false;
    for (const event of news) {
      if (event.jobId !== job.id || event.botId !== job.botId) continue;
      const key = event.key;
      turnOver ||= key.startsWith('turn:') || key.startsWith('closed:');
      if (key.startsWith('turn:') && !job.ended && !job.paused && !Object.values(old?.seenTurns ?? {}).includes(key.slice(5))) {
        lines.push(event.turnStatus ? `Turn ${event.turnStatus}` : 'Session interrupted');
      } else if (key.startsWith('review.')) lines.push(event.text.startsWith('Changes were requested') ? 'Changes requested' : 'New review comments');
      else if (key.startsWith('stall:')) lines.push('Progress check needed');
      else if (key.startsWith('conflicts:')) lines.push('Merge conflicts');
      else if (key.startsWith('typed:')) lines.push('Message not delivered');
      else if (key.startsWith('closed:')) lines.push('Work interrupted by shutdown');
    }
    if (lines.length) append(draft, sessionId, job, lines.join(' · '), rowState(draft, sessionId, old, job, turnOver));
  }
}

/**
 * Where the job stands as a row is written. A write knows nothing of its sessions, so a job that was set going
 * reads as working until a turn of it ends.
 */
function rowState(draft: BotState, sessionId: string, old: BotJob | undefined, job: BotJob, turnOver: boolean): BotJobStatus {
  const status = jobStatus(job, []);
  // Only a job at rest can be held.
  if (job.hold && (status === 'deciding' || status === 'review')) return 'on-hold';
  if (turnOver || job.stopped || (status !== 'deciding' && status !== 'idle' && status !== 'review')) return status;
  const began = job.sessionIds.length > (old?.sessionIds.length ?? 0) || job.autoTurns > (old?.autoTurns ?? 0) ||
    !!old?.stopped || !!old?.paused || !!old?.ended;
  const was = draft.recaps?.findLast((entry) => entry.sessionId === sessionId && entry.rows.some((row) => row.jobId === job.id))
    ?.rows.findLast((row) => row.jobId === job.id)?.state;
  return began || was === 'working' ? 'working' : status;
}

export function recordDecision(draft: BotState, jobId: string, item: string, resolved: boolean): void {
  const job = draft.jobs.find((entry) => entry.id === jobId);
  const sessionId = job && draft.bots.find((bot) => bot.id === job.botId)?.chatSessionId;
  if (!sessionId || !job || job.ended) return;
  const source = `${item}:${resolved ? 'closed' : 'open'}`;
  if (draft.recaps?.some((entry) => entry.sessionId === sessionId && entry.rows.some((row) => row.jobId === jobId && row.source === source))) return;
  const state = resolved && jobStatus(job, []) !== 'needs-you' ? 'working' : 'needs-you';
  append(draft, sessionId, job, resolved ? 'Decision request closed' : 'Decision needed in job session', state, source);
}

function append(draft: BotState, sessionId: string, job: BotJob, text: string, state: BotJobStatus, source?: string): void {
  const recaps = draft.recaps ??= [];
  let recap = recaps.findLast((entry) => entry.sessionId === sessionId && !entry.before);
  if (!recap) recaps.push(recap = { sessionId, rows: [] });
  const url = job.pr?.url;
  recap.rows.push({ jobId: job.id, title: job.title, text, source, state, ...(url && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(url) ? { url } : {}) });
}
