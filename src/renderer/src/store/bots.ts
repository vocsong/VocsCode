/** Bots, their jobs and suggestions, mirrored from the main process, and which bot dialog is open. */
import { create } from 'zustand';
import { limitShort } from '@shared/bot-limits';
import { EMPTY_BOTS, isOpenJob, isOverJob, jobStatus, type Bot, type BotDecision, type BotJob, type BotJobStatus, type BotsSnapshot, type JobRecap } from '@shared/bots';
import type { MergeCard, SessionMeta } from '@shared/types';
import { canInvoke, invoke, on } from '../api';
import { toastError, useStore } from '../store';

interface BotsState extends BotsSnapshot {
  loaded: boolean;
  /** `null` closed; an empty object makes a new bot. */
  editor: { botId?: string } | null;
  /** The project whose leftovers are under review. */
  leftovers: string | null;
  /** The project whose Verification view is open. */
  project: string | null;
  /** Bots whose ended jobs the sidebar shows, for as long as the window is open. */
  showEnded: string[];
  /** Bots' chats show every step, as a session does. Off at every start. */
  details: boolean;
}

export const useBots = create<BotsState>(() => ({ ...EMPTY_BOTS, loaded: false, editor: null, leftovers: null, project: null, showEnded: [], details: false }));

/** Only the desktop's own window has bots; a paired browser is refused these channels. */
export const canUseBots = (): boolean => canInvoke('bots:snapshot');

/** How many ended jobs a list shows, newest first. */
export const ENDED_JOBS_SHOWN = 20;

/** The ended ones among these, which come newest first. Those that still hold something lead and are never cut off, since nothing else shows where that is. */
export function endedJobs(jobs: readonly BotJob[]): BotJob[] {
  const ended = jobs.filter(isOverJob);
  const holding = ended.filter(isOpenJob);
  return [...holding, ...ended.filter((job) => !isOpenJob(job)).slice(0, Math.max(0, ENDED_JOBS_SHOWN - holding.length))];
}

/** One subscription per window, independent of what is mounted. */
export function connectBots(): () => void {
  if (!canUseBots()) return () => undefined;
  let live = true;
  let pushed = false;
  const off = on('push:botsChanged', (snapshot) => {
    pushed = true;
    if (live) useBots.setState({ problem: undefined, decisions: undefined, reviews: undefined, ownReviews: undefined, reviewProblem: undefined, autoReviews: undefined, automation: undefined, mergeQueue: undefined, tuning: undefined, ...snapshot, loaded: true });
  });
  void invoke('bots:snapshot', undefined).then(
    ({ notice, ...snapshot }) => {
      // Stays until it is clicked away: it is said once, and nobody may be looking yet.
      if (live && notice) useStore.setState((s) => ({ toasts: [...s.toasts, { id: 'bots-notice', kind: 'error', text: notice }] }));
      if (live && !pushed) useBots.setState({ ...snapshot, loaded: true });
    },
    (error: unknown) => { if (live && !pushed) useBots.setState({ loaded: true, problem: error instanceof Error ? error.message : String(error) }); }
  );
  return () => { live = false; off(); };
}

export const editBot = (botId?: string): void => useBots.setState({ editor: botId ? { botId } : {} });
export const showBotDetails = (details: boolean): void => useBots.setState({ details });
export const showProjectVerification = (root: string): void => useBots.setState({ project: root });
export const reviewLeftovers = (root: string): void => useBots.setState({ leftovers: root });

/** Shows or hides a bot's jobs in the sidebar. Saved at once in this window too, so that a second one right after builds on the first. */
export function showBotJobs(botId: string, open: boolean): void {
  const { settings } = useStore.getState();
  if (!settings) return;
  const expandedBots = { ...settings.expandedBots, [botId]: open };
  useStore.setState({ settings: { ...settings, expandedBots } });
  void invoke('settings:update', { expandedBots }).catch(toastError);
}

/** A bot's conversation once it is in the list, whose push can arrive after the reply that names a new one. */
async function conversation(channel: 'bots:open' | 'bots:fresh', id: string): Promise<string> {
  const { sessionId } = await invoke(channel, { id });
  if (!useStore.getState().sessions.some((session) => session.id === sessionId)) {
    useStore.getState().setSessions(await invoke('sessions:list', undefined));
  }
  return sessionId;
}

/** Opens a bot's conversation, made on first use: in the active pane, or on the right. */
export async function openBot(id: string, pane?: 'right'): Promise<void> {
  await useStore.getState().setActive(await conversation('bots:open', id), pane);
}

/** Archives a bot's conversation and opens a new one in its place. */
export async function startFresh(bot: Bot): Promise<void> {
  const start = () => conversation('bots:fresh', bot.id);
  if (bot.chatSessionId) await useStore.getState().succeedSession(bot.chatSessionId, start);
  else await useStore.getState().setActive(await start());
}

/** A bot's chat has no Git panel, so a pull request opens in the session of the job it belongs to. False when it is no job's. */
export async function openJobPullRequest(url: string): Promise<boolean> {
  const job = useBots.getState().jobs.findLast((entry) => entry.pr?.url === url);
  const [session] = job ? sessionsOf(job, useStore.getState().sessions) : [];
  if (!session) return false;
  await useStore.getState().setActive(session.id);
  return useStore.getState().openPullRequestLink(session.id, url);
}

export const sessionsOf = (job: BotJob, sessions: readonly SessionMeta[]): SessionMeta[] =>
  job.sessionIds.flatMap((id) => sessions.find((session) => session.id === id) ?? []);

/** A job, where it stands, and its sessions. */
export interface OpenJob { job: BotJob; status: BotJobStatus; sessions: SessionMeta[] }

export function withStatus(job: BotJob, sessions: readonly SessionMeta[]): OpenJob {
  const own = sessionsOf(job, sessions);
  return { job, status: jobStatus(job, own), sessions: own };
}

const NO_JOBS: BotJob[] = [];
const NO_SESSIONS: SessionMeta[] = [];

/** The bot whose current conversation this is, if it is one. */
export const chatBotId = (session: SessionMeta): string | undefined => (session.bot?.role === 'chat' && !session.archived ? session.bot.botId : undefined);

const jobRank = (status: BotJobStatus | undefined): number =>
  status === 'needs-you' ? 0 : status === 'done' || status === 'dropped' || status === 'kept' ? 3 : status === 'queued' || status === 'on-hold' ? 2 : 1;

type RecapRows = JobRecap['rows'];
const NO_ROWS: RecapRows = [];

/** One job in the list of a bot's chat. */
export interface ListedJob {
  id: string;
  title: string;
  /** Absent for a job deleted since: only what was recorded of it is left. */
  live?: OpenJob;
  status?: BotJobStatus;
  /** What happened to it since the user last wrote. */
  rows: RecapRows;
}

/**
 * The jobs of the bot whose chat this is: the open ones, and whatever else something happened to since the user
 * last wrote. Those that need the user come first, then those under way, those still to start and those over,
 * newest first among equals.
 */
export function useChatJobs(session: SessionMeta): ListedJob[] {
  const botId = chatBotId(session);
  const jobs = useBots((s) => (botId ? s.jobs : NO_JOBS));
  const rows = useBots((s) => (botId ? s.recaps?.findLast((entry) => entry.sessionId === session.id && !entry.before)?.rows : undefined)) ?? NO_ROWS;
  const sessions = useStore((s) => (botId ? s.sessions : NO_SESSIONS));
  if (!botId) return [];
  const happened = Map.groupBy(rows, (row) => row.jobId);
  const own = jobs.filter((job) => job.botId === botId);
  const ids = new Set([...own.filter((job) => !isOverJob(job)).map((job) => job.id), ...happened.keys()]);
  return Array.from(ids, (id) => {
    const job = own.find((entry) => entry.id === id);
    const recorded = happened.get(id) ?? NO_ROWS;
    const live = job && withStatus(job, sessions);
    return { id, live, rows: recorded, title: job?.title ?? recorded.at(-1)?.title ?? id, status: live ? live.status : recorded.at(-1)?.state };
  }).sort((a, b) => jobRank(a.status) - jobRank(b.status) || (b.live?.job.createdAt ?? 0) - (a.live?.job.createdAt ?? 0));
}

/** One thing the user has to decide on, wherever it came from. */
export type Waiting = { kind: 'decision'; decision: BotDecision } | { kind: 'merge'; itemId: string; card: MergeCard } | { kind: 'job'; job: BotJob; session: SessionMeta };

const NO_DECISIONS: BotDecision[] = [];

/** Whether that merge card is one of those above the message box of this conversation. */
const waitsAbove = (job: BotJob): boolean => !job.ended && !!job.mergeRequest?.cardId && job.pr?.state === 'open';

/** All that waits for the user in this bot's chat, oldest first. */
export function useWaiting(session: SessionMeta): Waiting[] {
  const botId = chatBotId(session);
  const jobs = useBots((s) => (botId ? s.jobs : NO_JOBS));
  const decisions = useBots((s) => (botId ? s.decisions : undefined)) ?? NO_DECISIONS;
  const sessions = useStore((s) => (botId ? s.sessions : NO_SESSIONS));
  if (!botId) return [];
  const own = jobs.filter((job) => job.botId === botId && !job.ended);
  return [
    ...decisions.filter((entry) => entry.botId === botId && entry.state === 'open').map((decision) => ({ at: decision.at, entry: { kind: 'decision' as const, decision } })),
    ...own.flatMap((job) => {
      const { pr, mergeRequest: request } = job;
      if (!waitsAbove(job) || !pr || !request?.cardId) return [];
      const { head, base, summary, reason = 'This bot asks before it merges.' } = request;
      return [{ at: request.at, entry: { kind: 'merge' as const, itemId: request.cardId, card: { url: pr.url, head, base, summary, reason, sessionId: session.id, source: 'tool' as const } } }];
    }),
    ...own.flatMap((job) => sessionsOf(job, sessions).filter(({ status }) => status === 'awaiting').map((asks) => ({ at: asks.updatedAt, entry: { kind: 'job' as const, job, session: asks } })))
  ].sort((a, b) => a.at - b.at).map(({ entry }) => entry);
}

/** Whether this merge card's buttons are above the message box. */
export function useWaitsAbove(session: SessionMeta | undefined, itemId: string): boolean {
  return useBots((s) => !!session && !!chatBotId(session) && s.jobs.some((job) => job.mergeRequest?.cardId === itemId && waitsAbove(job)));
}

export interface BotSummary {
  /** What wants the user, if anything. */
  needs: number;
  working: number;
  /** Its last turn went wrong. */
  failed: boolean;
  line: string;
}

/** The one line under a bot's name: what wants you first, then what is going on. */
export function summarize(bot: Bot, jobs: readonly BotJob[], sessions: readonly SessionMeta[], decisions: readonly BotDecision[] = []): BotSummary {
  const chat = sessions.find((session) => session.id === bot.chatSessionId);
  const open = jobs.filter((job) => job.botId === bot.id && !isOverJob(job)).map((job) => ({ job, status: jobStatus(job, sessionsOf(job, sessions)) }));
  const having = (...wanted: BotJobStatus[]) => open.filter(({ status }) => wanted.includes(status));
  const waiting = having('needs-you');
  const asks = chat?.status === 'awaiting' ? 1 : 0;
  const [question, ...more] = decisions.filter((entry) => entry.botId === bot.id && entry.state === 'open');
  const working = having('working').length;
  const behind = having('background').length;
  const alone = !waiting.length && !!bot.limit?.needsYou && !bot.limit.off ? 1 : 0;
  const needs = waiting.length + asks + alone + (question ? 1 + more.length : 0);
  const failed = chat?.status === 'error' || chat?.unseenFailed === true;
  const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
  const says = (line: string): BotSummary => ({ needs, working: working + behind, failed, line });
  if (asks) return says('Has a question for you');
  if (question) return says(`Needs you: ${question.question}`);
  const [first] = waiting;
  if (first) return says(`Needs you: ${first.job.title}`);
  if (chat?.status === 'running' || chat?.status === 'starting') return says('Thinking…');
  if (bot.limit) return says(limitShort(bot.limit, Date.now()));
  if (failed) return says('Couldn’t answer. Open it to see why.');
  if (working) return says(`${many(working, 'job')} working`);
  if (behind) return says(`${many(behind, 'job')} working in the background`);
  const [paused] = having('paused');
  if (paused) return says(limitShort(paused.job.limit ?? {}, Date.now()));
  return says(open.length ? many(open.length, 'open job') : 'Idle');
}
