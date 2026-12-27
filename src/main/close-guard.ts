/**
 * Asks before the app closes on work that is still running. Kept Electron-free: index.ts says when
 * somebody wants to close, and shows what this decides.
 */
import { hasOngoingWork } from '../shared/ongoing';
import { mayNeverEnd, type CloseChoice, type CloseState, type CloseWork, type CloseWorkState } from '../shared/closing';
import type { SessionMeta } from '../shared/types';
import { describeError, type Logger } from './log';

/** An agent goes on from what its background work brought, or a bot from what its job did, some seconds later. */
const QUIET_MS = 20_000;
/** How long everything that is left may be held up before the user is asked again. */
const HELD_UP_MS = 60_000;
/** The same, when the user chose to wait although they were told. */
const REMIND_MS = 10 * 60_000;
/** A window that doesn't show the question by then can't. */
const SHOWN_MS = 3000;

export interface CloseGuardDeps {
  work: () => CloseWork[];
  /** Shows this in the window, or takes it away. False when there is no window. */
  show: (state: CloseState | null) => boolean;
  /** The user has to see the question. `asked`: they just tried to close, so the window may come to the front. */
  alert: (asked: boolean) => void;
  /** Asks without the window's help. */
  askNatively: (state: CloseState) => Promise<CloseChoice>;
  quit: () => void;
  log: Logger;
}

/** Automated runs quit whenever they like, unless a test is about this very question. */
export function warnsBeforeClosing(env: NodeJS.ProcessEnv): boolean {
  if (env.VOCS_CODE_AUTOQUIT) return false;
  return env.VOCS_CODE_CLOSE_WARNING === '1' || env.VOCS_CODE_E2E_UI !== '1' && env.HARNESS_E2E !== '1';
}

export interface CloseWorkSources {
  sessions: readonly SessionMeta[];
  bots: readonly { id: string; name: string }[];
  jobs: readonly { id: string; title: string; sessionIds: readonly string[] }[];
  /** Being started or written to right now, or about to go on by itself. */
  isJobWorking: (jobId: string) => boolean;
  /** Whether a bot's session has nothing left to go on with. */
  settled: (session: SessionMeta) => boolean;
}

export function closeWork({ sessions, bots, jobs, isJobWorking, settled }: CloseWorkSources, now = Date.now()): CloseWork[] {
  const stateOf = (session: SessionMeta): CloseWorkState | undefined => {
    if (session.archived) return undefined;
    if (session.status === 'awaiting') return 'needs-you';
    if (session.status === 'running' || session.status === 'starting' || session.queued) return 'working';
    if (hasOngoingWork(session)) return session.ongoing?.every((item) => mayNeverEnd(item, now)) ? 'endless' : 'working';
    return session.bot && !settled(session) ? 'working' : undefined;
  };
  const order = ['working', 'needs-you', 'endless'] as const;
  const states = new Map(sessions.map((session) => [session.id, stateOf(session)]));
  const ofJobs = new Set(jobs.flatMap((job) => job.sessionIds));
  const work = [
    ...jobs.flatMap((job): CloseWork[] => {
      const found = job.sessionIds.map((id) => states.get(id));
      const state = order.find((entry) => found.includes(entry)) ?? (isJobWorking(job.id) ? 'working' : undefined);
      return state ? [{ id: job.id, kind: 'job', title: job.title, state }] : [];
    }),
    ...sessions.flatMap((session): CloseWork[] => {
      const state = states.get(session.id);
      if (!state || ofJobs.has(session.id)) return [];
      const bot = session.bot?.role === 'chat' ? bots.find(({ id }) => id === session.bot?.botId) : undefined;
      return [bot ? { id: session.id, kind: 'bot', title: bot.name, state } : { id: session.id, kind: 'session', title: session.title, state }];
    })
  ];
  // The few that are named are first of all those that won't end by themselves.
  const first = ['needs-you', 'endless', 'working'] as const;
  return first.flatMap((state) => work.filter((entry) => entry.state === state));
}

export class CloseGuard {
  private current: CloseState | null = null;
  private lastId = 0;
  private leaving = false;
  private passUntil = 0;
  /** Since when nothing has been working, while waiting. */
  private quietSince?: number | undefined;
  /** What everything that is left is held up by, and since when. */
  private heldUp?: { by: string; since: number } | undefined;
  /** What the user knew to be held up when they chose to wait. */
  private known = new Set<string>();
  /** The window can't show the question, so the system does. */
  private native = false;
  private ticker?: NodeJS.Timeout | undefined;
  private unseen?: NodeJS.Timeout | undefined;

  constructor(private readonly deps: CloseGuardDeps) {}

  state(): CloseState | null { return this.native ? null : this.current; }

  /** Somebody wants to close. True: not now, the user is being asked. */
  hold(): boolean {
    if (this.leaving || Date.now() < this.passUntil) return false;
    const work = this.deps.work();
    if (!work.length) return false;
    this.ask(work, false);
    return true;
  }

  /** Whoever closes it in this time is not the user: an update that installs, or Windows shutting down. Either can still be called off. */
  letPass(ms: number): void {
    this.passUntil = Date.now() + ms;
    this.set(null);
  }

  /** The app is going, whatever is running. */
  letGo(): void {
    this.leaving = true;
    this.set(null);
  }

  /** The window shows the question. */
  shown(id: number): void {
    if (this.current?.id === id) clearTimeout(this.unseen);
  }

  answer(id: number, choice: CloseChoice): void {
    if (this.current?.id !== id) return;
    this.deps.log('info', `close warning: ${choice}`);
    if (choice === 'keep') this.set(null);
    else if (choice === 'wait') this.wait();
    else this.leave();
  }

  private leave(): void {
    this.letGo();
    this.deps.quit();
  }

  private ask(work: CloseWork[], again: boolean): void {
    // The system's own question is still open.
    if (this.native) return;
    this.deps.log('info', `close warning: ${again ? 'asking again' : 'asking'}, ${work.length} at work`);
    const state: CloseState = { id: ++this.lastId, phase: 'asking', ...(again ? { again } : {}), work };
    const visible = this.set(state);
    this.deps.alert(!again);
    if (!visible) this.fallBack(state);
    else this.unseen = setTimeout(() => this.fallBack(state), SHOWN_MS);
  }

  private fallBack(state: CloseState): void {
    this.deps.log('warn', 'close warning: the window did not show it, asking with a system dialog');
    this.native = true;
    this.deps.show(null);
    void this.deps.askNatively(state).catch((error: unknown) => {
      this.deps.log('warn', `close warning: the system dialog failed: ${describeError(error)}`);
      return 'keep' as const;
    }).then((choice) => {
      this.native = false;
      this.answer(state.id, choice);
    });
  }

  private wait(): void {
    const work = this.deps.work();
    this.known = new Set(work.filter((entry) => entry.state !== 'working').map(({ id, state }) => `${id} ${state}`));
    this.quietSince = undefined;
    this.heldUp = undefined;
    this.set({ id: ++this.lastId, phase: 'waiting', work });
    this.tick();
  }

  private set(state: CloseState | null): boolean {
    clearTimeout(this.unseen);
    const before = this.current;
    this.current = state;
    if (!state) {
      clearInterval(this.ticker);
      this.ticker = undefined;
    } else this.ticker ??= setInterval(() => this.tick(), 1000);
    return state || before ? this.deps.show(state) : true;
  }

  /** Looks at what is left. */
  private tick(): void {
    const state = this.current;
    if (!state || this.native) return;
    const work = this.deps.work();
    if (JSON.stringify(work) !== JSON.stringify(state.work)) {
      this.current = { ...state, work };
      this.deps.show(this.current);
    }
    if (state.phase !== 'waiting') return;
    const now = Date.now();
    if (!work.length) {
      this.heldUp = undefined;
      this.quietSince ??= now;
      if (now - this.quietSince >= QUIET_MS) this.leave();
      return;
    }
    this.quietSince = undefined;
    if (work.some((entry) => entry.state === 'working')) {
      this.heldUp = undefined;
      return;
    }
    const reasons = work.map((entry) => `${entry.id} ${entry.state}`);
    const by = reasons.join('\n');
    if (this.heldUp?.by !== by) this.heldUp = { by, since: now };
    if (now - this.heldUp.since >= (reasons.every((reason) => this.known.has(reason)) ? REMIND_MS : HELD_UP_MS)) this.ask(work, true);
  }
}
