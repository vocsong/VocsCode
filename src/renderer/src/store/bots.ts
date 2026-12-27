/** Bots, their jobs and suggestions, mirrored from the main process, and which bot dialog is open. */
import { create } from 'zustand';
import { EMPTY_BOTS, isOpenJob, jobStatus, type Bot, type BotJob, type BotJobStatus, type BotsSnapshot } from '../../../shared/bots';
import type { SessionMeta } from '../../../shared/types';
import { canInvoke, invoke, on } from '../api';
import { useStore } from '../store';

interface BotsState extends BotsSnapshot {
  loaded: boolean;
  /** `null` closed; an empty object makes a new bot. */
  editor: { botId?: string } | null;
  /** The project whose leftovers are under review. */
  leftovers: string | null;
}

export const useBots = create<BotsState>(() => ({ ...EMPTY_BOTS, loaded: false, editor: null, leftovers: null }));

/** Only the desktop's own window has bots; a paired browser is refused these channels. */
export const canUseBots = (): boolean => canInvoke('bots:snapshot');

/** One subscription per window, independent of what is mounted. */
export function connectBots(): () => void {
  if (!canUseBots()) return () => undefined;
  let live = true;
  let pushed = false;
  const off = on('push:botsChanged', (snapshot) => {
    pushed = true;
    if (live) useBots.setState({ problem: undefined, ...snapshot, loaded: true });
  });
  void invoke('bots:snapshot', undefined).then(
    (snapshot) => { if (live && !pushed) useBots.setState({ ...snapshot, loaded: true }); },
    (error: unknown) => { if (live && !pushed) useBots.setState({ loaded: true, problem: error instanceof Error ? error.message : String(error) }); }
  );
  return () => { live = false; off(); };
}

export const editBot = (botId?: string): void => useBots.setState({ editor: botId ? { botId } : {} });
export const reviewLeftovers = (root: string): void => useBots.setState({ leftovers: root });

export async function openBot(id: string): Promise<void> {
  const { sessionId } = await invoke('bots:open', { id });
  // The list push that carries a new conversation can arrive after this reply.
  if (!useStore.getState().sessions.some((session) => session.id === sessionId)) {
    useStore.getState().setSessions(await invoke('sessions:list', undefined));
  }
  await useStore.getState().setActive(sessionId);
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

export interface OpenJob { job: BotJob; status: BotJobStatus; sessions: SessionMeta[] }

const NO_JOBS: BotJob[] = [];
const NO_SESSIONS: SessionMeta[] = [];

/** The bot whose current conversation this is, if it is one. */
const chatBotId = (session: SessionMeta): string | undefined => (session.bot?.role === 'chat' && !session.archived ? session.bot.botId : undefined);

/** How many open jobs a bot's chat shows; none in any other session. */
export const useOpenJobCount = (session: SessionMeta): number => {
  const botId = chatBotId(session);
  return useBots((s) => (botId ? s.jobs.filter((job) => job.botId === botId && isOpenJob(job)).length : 0));
};

const jobRank = (status: BotJobStatus): number => (status === 'needs-you' ? 0 : status === 'queued' ? 2 : 1);

/** The open jobs of the bot whose chat this is: those that need the user first, those still to start last, newest first among equals. */
export function useOpenJobs(session: SessionMeta): OpenJob[] {
  const botId = chatBotId(session);
  const jobs = useBots((s) => (botId ? s.jobs : NO_JOBS));
  const sessions = useStore((s) => (botId ? s.sessions : NO_SESSIONS));
  return jobs.filter((job) => job.botId === botId && isOpenJob(job))
    .map((job) => { const own = sessionsOf(job, sessions); return { job, status: jobStatus(job, own), sessions: own }; })
    .sort((a, b) => jobRank(a.status) - jobRank(b.status) || b.job.createdAt - a.job.createdAt);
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
export function summarize(bot: Bot, jobs: readonly BotJob[], sessions: readonly SessionMeta[]): BotSummary {
  const chat = sessions.find((session) => session.id === bot.chatSessionId);
  const open = jobs.filter((job) => job.botId === bot.id && isOpenJob(job)).map((job) => ({ job, status: jobStatus(job, sessionsOf(job, sessions)) }));
  const having = (...wanted: BotJobStatus[]) => open.filter(({ status }) => wanted.includes(status));
  const waiting = having('needs-you');
  const asks = chat?.status === 'awaiting' ? 1 : 0;
  const working = having('working').length;
  const needs = waiting.length + asks;
  const failed = chat?.status === 'error' || chat?.unseenFailed === true;
  const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
  const says = (line: string): BotSummary => ({ needs, working, failed, line });
  if (asks) return says('Has a question for you');
  const [first] = waiting;
  if (first) return says(`Needs you: ${first.job.title}`);
  if (chat?.status === 'running' || chat?.status === 'starting') return says('Thinking…');
  if (failed) return says('Couldn’t answer. Open it to see why.');
  if (working) return says(`${many(working, 'job')} working`);
  return says(open.length ? many(open.length, 'open job') : 'Idle');
}
