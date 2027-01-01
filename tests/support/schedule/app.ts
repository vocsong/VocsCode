/** One run of the app: the real review code, between sessions and jobs that are played. */
import { act, branchName, commitOf, fileIn, folderOf, headOf, look, PROFILE, ROOT, type AppRun, type Outside } from './outside';
import path from 'node:path';
import { AUTOMATION_FILENAME } from '../../../src/main/bots/private-files';
import type { Automation } from '../../../src/main/bots/automation';
import { BotContext, type BotsDeps } from '../../../src/main/bots/context';
import { AtWork } from '../../../src/main/bots/jobs';
import { BotLimits } from '../../../src/main/bots/limits';
import type { BotState } from '../../../src/main/bots/store';
import { ReviewService, type ReviewJobs } from '../../../src/main/review/service';
import { defaultSettings } from '../../../src/main/settings';
import type { Bot, BotJob } from '../../../src/shared/bots';
import type { AppSettings, BotSessionTag, SessionEvent, SessionMeta, TranscriptItem } from '../../../src/shared/types';

/** Something a model was asked to do. `packet`: the findings, which go to a builder. */
export interface Asked { as: 'review' | 'packet'; job: number; session: string; attempt?: string; /** The commit it is about. */ commit: string; /** Where the job was at that moment. */ head: string }
/** A reviewer's turn that ended by itself. `head`: where the job was by then. */
export interface Reported { attempt: string; commit: string; head: string }

/** What is still there when the app is not. */
export interface Lasting extends Outside {
  bots: BotState;
  sessions: Map<string, { meta: SessionMeta; items: TranscriptItem[] }>;
  asked: Asked[];
  reported: Reported[];
  /** Called in the moment something reaches a model. */
  onAsked(one: Asked): void;
}

export const builderId = (job: number): string => `builder-${job}`;
export const jobId = (job: number): string => `job_${job}`;
export const switchedOff = (world: Outside): boolean => { const text = world.files.get(path.join(PROFILE, AUTOMATION_FILENAME)); return !!text && (JSON.parse(text) as { stopped: boolean }).stopped; };
const tagOf = (meta: SessionMeta) => meta.bot?.role === 'review' ? meta.bot : undefined;
const numberOf = (id: string): number => Number(id.slice('job_'.length));

export function stage(jobs: number): Lasting {
  const at = Date.now();
  const bot = { id: 'bot_1', name: 'Dev', role: 'Builds.', color: 'blue', harness: 'claude', projects: 'all', permissionMode: 'full-auto', merge: 'ask', proactivity: 'suggest', hours: { from: 0, to: 24 }, createdAt: at, updatedAt: at, chatSessionId: null, memory: [] } as unknown as Bot;
  const config = { harness: 'claude', projectRoot: ROOT, permissionMode: 'full-auto', useWorktree: false } as SessionMeta['config'];
  const all = Array.from({ length: jobs }, (_, job) => job);
  const job = (one: number): BotJob => ({ id: jobId(one), botId: bot.id, title: `Job ${one}`, brief: 'Build it.', projectRoot: ROOT, createdAt: at, updatedAt: at, sessionIds: [builderId(one)], builderSessionId: builderId(one), worktree: { path: folderOf(one), branch: branchName(one), base: null }, extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {} } as unknown as BotJob);
  return {
    app: { dead: false }, files: new Map(), copies: new Map(), branches: all.map(() => ({ commits: 1, sound: false })), asked: [], reported: [], onAsked: () => undefined,
    bots: { bots: [bot], jobs: all.map(job), events: [], pauses: [], restore: [], unread: [] } as unknown as BotState,
    sessions: new Map(all.map((one) => [builderId(one), { items: [], meta: { id: builderId(one), title: `Job ${one}`, status: 'idle', cwd: folderOf(one), createdAt: at, updatedAt: at, config, bot: { botId: bot.id, role: 'job', jobId: jobId(one) } } as unknown as SessionMeta }]))
  };
}

const reportOn = (commit: string, sound: boolean): string => `\`\`\`json\n${JSON.stringify({
  schemaVersion: 1, axis: 'standards', outcome: sound ? 'pass' : 'changes_requested', inspected: [fileIn(commit)], limitations: [],
  findings: sound ? [] : [{ id: 'F1', classification: 'defect', impact: 'Wrong.', location: `${fileIn(commit)}:1`, expected: '3', observed: '-1', path: ['Call it'] }]
})}\n\`\`\``;

export class App {
  readonly reviews: ReviewService;
  readonly automation: Automation;
  ready = false;
  private readonly run: AppRun;
  private readonly limits: BotLimits;
  /** Jobs whose builder is being written to, which are not at rest then. */
  private readonly writing = new Set<number>();

  /** `change`: what is broken on purpose, to see that it is noticed. */
  constructor(private readonly world: Lasting, change?: (reviews: ReviewService) => void) {
    this.run = world.app = { dead: false };
    let current = structuredClone(world.bots);
    let chain: Promise<unknown> = Promise.resolve();
    const store = {
      get current() { return current; },
      update: <T>(edit: (draft: BotState) => T): Promise<T> => {
        const saving = chain.then(async () => {
          const draft = structuredClone(current);
          const result = edit(draft);
          await act('disk: save the bots', () => { world.bots = structuredClone(draft); });
          current = draft;
          return result;
        });
        chain = saving.then(() => undefined, () => undefined);
        return saving;
      }
    };
    const settings: AppSettings = { ...defaultSettings(), providers: [], folders: [ROOT] };
    const ctx = new BotContext({
      userData: PROFILE, store, sessions: this.sessions(), settings: () => settings, changed: () => undefined, log: () => undefined,
      waits: { settleMs: 5, continueMs: 40, batchMs: 5, pollMs: 40, retryMs: 10, pauseMs: 20, readMs: 50, stuckMs: 60_000, answerMs: 20_000, tidyMs: [5], limitMs: 10 }
    } as unknown as BotsDeps);
    this.automation = ctx.automation;
    this.limits = new BotLimits(ctx, () => this.reviews.soon());
    this.reviews = new ReviewService(ctx, this.limits, this.jobs(ctx), async () => undefined, async () => true);
    change?.(this.reviews);
  }

  /** In the order of `BotService.start`. */
  async start(): Promise<void> {
    await this.reviews.start();
    this.reviews.resume();
    this.ready = true;
  }

  /** As `BotService.stopAutomation` does. */
  async stopAll(): Promise<void> { await Promise.all([this.automation.stopAll(), this.reviews.stopAll()]); }
  async allow(): Promise<void> { await this.automation.allow(); this.reviews.soon(); }
  /** As `BotService.close` does. */
  async close(): Promise<void> {
    this.ready = false;
    this.limits.close();
    await Promise.all([this.reviews.close(), this.automation.close()]);
    this.end();
  }
  /** From one moment to the next, as when the power goes. */
  end(): void {
    this.ready = false;
    this.run.dead = true;
    for (const { meta } of this.world.sessions.values()) meta.status = 'idle';
  }

  private emit(id: string, event: SessionEvent): void {
    const session = this.world.sessions.get(id);
    if (!session) return;
    session.meta.updatedAt = ++this.stamp;
    if (event.type === 'status') session.meta.status = event.status;
    if (event.type === 'item.upsert') session.items = [...session.items.filter((item) => item.id !== event.item.id), event.item];
    this.reviews.onEvent(session.meta, event);
    this.reviews.soon();
  }
  private stamp = Date.now();
  private items = 0;
  private say(id: string, item: object): void { this.emit(id, { type: 'item.upsert', item: { id: `${id}-${this.stamp}-${++this.items}`, ts: Date.now(), ...item } as TranscriptItem }); }
  private endTurn(id: string, status: 'completed' | 'interrupted' = 'completed'): void {
    this.say(id, { kind: 'turn', status });
    this.emit(id, { type: 'status', status: 'idle' });
  }
  /** The harness says once more that the last reviewer is done. */
  again(): void {
    const last = this.world.reported.at(-1);
    const session = [...this.world.sessions.values()].find(({ meta }) => last && tagOf(meta)?.attemptId === last.attempt);
    if (session) this.endTurn(session.meta.id);
  }
  committed(job: number): void { this.emit(builderId(job), { type: 'status', status: this.world.sessions.get(builderId(job))?.meta.status ?? 'idle' }); }

  private sessions(): BotsDeps['sessions'] {
    const { world } = this;
    const find = (id: string) => { const session = world.sessions.get(id); if (!session) throw new Error('Session not found'); return session; };
    const played = {
      get: (id: string) => world.sessions.get(id)?.meta,
      list: () => [...world.sessions.values()].map(({ meta }) => meta),
      transcript: (id: string) => look(`sessions: read ${id}`, () => structuredClone(world.sessions.get(id)?.items ?? [])),
      routineState: (id: string) => world.sessions.get(id)?.meta.status === 'running' ? 'busy' : 'idle',
      isPassing: () => false, note: () => undefined,
      createForBot: ({ title, config }: { title: string; config: SessionMeta['config'] }, bot: Extract<BotSessionTag, { role: 'review' }>, cwd: string) => act('sessions: open a reviewer', () => {
        const meta = { id: `reviewer-${world.sessions.size}`, title, status: 'idle', cwd, createdAt: Date.now(), updatedAt: ++this.stamp, config, bot } as unknown as SessionMeta;
        world.sessions.set(meta.id, { meta, items: [] });
        return meta;
      }),
      archiveForBot: (id: string) => act(`sessions: put ${id} away`, () => {
        const { meta } = find(id);
        if (meta.status === 'running') this.endTurn(id, 'interrupted');
        meta.archived = true;
      }),
      deliverBot: async (id: string, text: string, _from: object, _mode: string, { signal }: { signal: AbortSignal }) => {
        signal.throwIfAborted();
        await act(`sessions: write to ${id}`, () => {
          signal.throwIfAborted();
          const { meta } = find(id);
          if (meta.archived || meta.status === 'running') throw new Error('The session no longer accepts this message.');
          this.say(id, { kind: 'user', text });
          this.emit(id, { type: 'status', status: 'running' });
          void this.model(meta);
        });
      }
    };
    return played as unknown as BotsDeps['sessions'];
  }

  /** What the model does with what it was just told. */
  private async model(meta: SessionMeta): Promise<void> {
    const { world } = this;
    const tag = tagOf(meta);
    const job = numberOf(meta.bot?.role === 'chat' ? '' : meta.bot?.jobId ?? '');
    const branch = world.branches[job];
    if (!branch) throw new Error('No such job');
    const copy = tag && world.copies.get(tag.attemptId);
    const commit = copy?.head ?? headOf(job);
    const one: Asked = { as: tag ? 'review' : 'packet', job, session: meta.id, ...(tag ? { attempt: tag.attemptId } : {}), commit, head: headOf(job) };
    world.onAsked(one);
    world.asked.push(one);
    await look(`model: ${meta.id} is done`, () => undefined);
    // Stopped, or put away, before it was done.
    if (meta.status !== 'running') return;
    if (tag) {
      this.say(meta.id, { kind: 'assistant', text: reportOn(commit, commit === commitOf(job, branch.commits) && branch.sound), model: 'claude-opus-5-6' });
      world.reported.push({ attempt: tag.attemptId, commit, head: headOf(job) });
    } else {
      branch.commits++;
      branch.sound = true;
      this.say(meta.id, { kind: 'assistant', text: 'F1: fixed', model: 'claude-opus-5-6' });
    }
    this.endTurn(meta.id);
  }

  private jobs(ctx: BotContext): ReviewJobs {
    const isQuiet = ({ id }: BotJob) => !this.writing.has(numberOf(id)) && this.world.sessions.get(builderId(numberOf(id)))?.meta.status !== 'running';
    return {
      isQuiet, isOpenToMessages: () => true, hasRoom: () => true, isStopped: () => false, launchReady: () => undefined,
      takeAutoTurn: async (id) => { await ctx.editJob(id, (draft) => { draft.autoTurns++; }); return true; },
      message: async (id, text, { now: { against, signal } }) => {
        const job = numberOf(id);
        if (!isQuiet(ctx.job(id))) throw new AtWork();
        this.writing.add(job);
        try {
          await ctx.editJob(id, (draft) => { draft.autoTurns++; });
          const why = await against();
          if (why) throw new Error(why);
          await ctx.deps.sessions.deliverBot(builderId(job), text, { name: 'Dev', kind: 'message', title: '' }, 'now', { signal, handOff: () => undefined });
          return 'Sent.';
        } finally { this.writing.delete(job); }
      }
    };
  }
}
