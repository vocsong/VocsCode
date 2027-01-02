/**
 * A bots world for tests: the real service, session manager, session store and Git, with the model
 * and GitHub scripted. Import after mocking `../src/main/harness/registry`.
 */
import { execFileSync, type ChildProcess } from 'node:child_process';
import { subscribe } from 'node:diagnostics_channel';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, expect, vi } from 'vitest';
import type { BotGitHub, BotsDeps, BotWaits } from '../../src/main/bots/context';
import { BotService } from '../../src/main/bots/service';
import { RoutineScheduler } from '../../src/main/routines/scheduler';
import { RoutineStore } from '../../src/main/routines/store';
import { BotStore, type BotState } from '../../src/main/bots/store';
import type { PrFacts } from '../../src/main/git';
import type { Logger } from '../../src/main/log';
import { createAdapter } from '../../src/main/harness/registry';
import type { HarnessAdapter, HarnessContext } from '../../src/main/harness/types';
import { SessionManager, type SessionManagerDeps } from '../../src/main/session-manager';
import { defaultSettings } from '../../src/main/settings';
import { SessionStore } from '../../src/main/store';
import { removeTree } from '../../src/main/util/remove-tree';
import type { BotJob, BotProfile } from '../../src/shared/bots';
import type { AppSettings, SessionMeta, TranscriptItem } from '../../src/shared/types';
import { makeTempDir } from './temp-dir';

export const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_NOSYSTEM: '1' }
}).trim();

export const there = (target: string) => fs.lstat(target).then(() => true, () => false);

export interface Turn {
  /** What the harness was sent, including anything put in front of it. */
  text: string;
  meta: SessionMeta;
  ctx: HarnessContext;
  /** Says something. `model`: what the harness names for it. */
  say(text: string, model?: string): void;
  /** Records a tool call, as an agent running a command would. */
  ran(command: string, output?: string, status?: 'done' | 'error'): void;
  /** Records the writing of a file, without writing it. */
  wrote(file: string, content: string): void;
  /** Calls one of the bot's own tools over its real endpoint. */
  call(tool: string, args?: object): Promise<{ ok: boolean; text: string }>;
}
type Script = (turn: Turn) => void | Promise<void>;

export interface World {
  dir: string;
  repo: string;
  service: BotService;
  routines: RoutineScheduler;
  manager: SessionManager;
  store: SessionStore;
  settings: AppSettings;
  notify: ReturnType<typeof vi.fn<SessionManagerDeps['notify']>>;
  /** Called once a clean-up gets as far as ending what the job left running. */
  endProcesses: ReturnType<typeof vi.fn<(sessionIds: readonly string[]) => Promise<void>>>;
  endStarted: ReturnType<typeof vi.fn<NonNullable<BotsDeps['endStarted']>>>;
  /** The terminal tabs in which something runs, by session. */
  openTabs: Map<string, string[]>;
  /** What the bots wrote to the log. */
  log: ReturnType<typeof vi.fn<Logger>>;
  prs: Map<string, PrFacts>;
  github: { [K in keyof BotGitHub]: ReturnType<typeof vi.fn<BotGitHub[K]>> };
  /** What the bot's conversation does with each turn. */
  chat: Script;
  /** What each job session does with each turn. */
  job: Script;
  chatTurns: string[];
  jobTurns: string[];
  /** What each runtime of a bot's conversation was told it is, in the order they started. */
  chatStarts: string[];
  /** Set to make every start of a bot's conversation fail with this, as a signed-out harness does. */
  chatRefuses?: string;
  /** The same for a job's session, once this has an answer. */
  jobRefuses?: (meta: SessionMeta) => string | undefined | Promise<string | undefined>;
  /** A message is refused once the turn for it has begun, as Pi does without a usable model. */
  promptRefuses?: ((meta: SessionMeta) => string | undefined) | undefined;
  /** What a start of the bot's conversation waits for. */
  chatOpening?: Promise<void>;
  /** What compacting a session's context takes. */
  compacting?: Promise<void>;
  /** What ending a turn early waits for. */
  interrupting?: Promise<void>;
  /** A turn that is stopped or crashes stays without an end, as in Pi. */
  leavesOpen?: boolean;
  /** A turn that is stopped ends as an error, as in Pi in the middle of a command. */
  stopsFail?: boolean;
  /** What the last look at a pull request waits for, right before GitHub gets the merge. */
  lastLook?: Promise<void>;
  /** What every look at a pull request waits for, as it does on GitHub. */
  looking?: (() => Promise<void>) | undefined;
  /** What going back to an earlier message waits for. */
  rewinding?: Promise<void>;
  clock: { now: number };
  /** When a session's own commands last did something, as the process list would say. Undefined: it can't be read. */
  signs: Map<string, number | undefined>;
  /** What a session left running that its harness says nothing of. */
  left: Map<string, string[]>;
  /** What ran on after a session was stopped. */
  outlived: Map<string, string[]>;
  /** Sessions whose commands the process list doesn't show. */
  unseen: Set<string>;
  /** What is saved right now, including what the window is never shown. Reading the file instead would hold up its next save on Windows. */
  state(): Readonly<BotState>;
  profile(over?: Partial<BotProfile>): BotProfile;
  jobOf(title: string): BotJob;
  sessionOf(job: BotJob, index?: number): SessionMeta;
  items(id: string): Promise<TranscriptItem[]>;
  /** Commits a file in a job's worktree. */
  commit(cwd: string, name: string, text: string): Promise<string>;
  openPr(job: BotJob, over?: Partial<PrFacts>): PrFacts;
  /** `chat` and `job`: what the next run of the app finds, already while it starts. */
  restart(over?: Pick<World, 'looking'> & Partial<Pick<World, 'chat' | 'job'>> & Pick<BotsDeps, 'runsFrom'>): Promise<World>;
  close(): Promise<void>;
}

const worlds: World[] = [];
/** A session saves itself a moment after it changed, which can bring back the folder of a world that is gone. */
const gone = new Set<string>();
afterAll(async () => {
  if (gone.size) await new Promise((resolve) => setTimeout(resolve, 500));
  for (const dir of gone) await removeTree(dir);
});
let item = 0;
/** What `quiet` watches of each world: how often something was saved or a session changed, and the saves under way. */
const stirs = new WeakMap<World, { moves: number; saving: number }>();

export async function makeWorld(over: { compute?: BotsDeps['compute']; dir?: string; files?: World['prs']; clock?: World['clock']; waits?: Partial<BotWaits>; looking?: World['looking']; chat?: World['chat']; job?: World['job']; runsFrom?: BotsDeps['runsFrom'] } = {}): Promise<World> {
  const fresh = !over.dir;
  const dir = over.dir ?? makeTempDir('vocs-bots-');
  const repo = path.join(dir, 'repo');
  if (fresh) {
    await fs.mkdir(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'core.autocrlf', 'false');
    await fs.writeFile(path.join(repo, '.gitignore'), 'node_modules/\n.vocs-code/\n');
    await fs.writeFile(path.join(repo, 'app.txt'), 'one\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'Start');
  }
  const userData = path.join(dir, 'data');
  await fs.mkdir(userData, { recursive: true });
  const store = new SessionStore(userData);
  await store.load();
  const settings: AppSettings = { ...defaultSettings(), providers: [], autoCompactionThreshold: undefined, folders: [repo] };
  const clock = over.clock ?? { now: Date.now() };
  const prs = over.files ?? new Map<string, PrFacts>();
  const notify = vi.fn<SessionManagerDeps['notify']>();
  const endProcesses = vi.fn<(sessionIds: readonly string[]) => Promise<void>>(async () => undefined);
  const openTabs: World['openTabs'] = new Map();
  const endStarted = vi.fn<NonNullable<BotsDeps['endStarted']>>(async (ids, stop, mayEnd) => { for (const id of ids) await stop(id); if (await mayEnd?.()) await endProcesses(ids); return true; });

  vi.mocked(createAdapter).mockImplementation((_id, ctx) => {
    let busy = false;
    let turns = 0;
    const say = (text: string, model?: string) => ctx.emit({ type: 'item.upsert', item: { id: `a_${++item}`, kind: 'assistant', ts: Date.now(), text, ...(model ? { model } : {}) } });
    const finish = (status: 'completed' | 'interrupted' | 'failed', error?: string) => {
      if (!busy) return;
      busy = false;
      ctx.emit({ type: 'item.upsert', item: { id: `t_${++item}`, kind: 'turn', ts: Date.now(), status, ...(error ? { error } : {}) } });
      ctx.emit({ type: 'status', status: 'idle' });
    };
    const cut = () => world.stopsFail ? finish('failed', 'This operation was aborted') : finish('interrupted');
    const call: Turn['call'] = async (tool, args = {}) => {
      const [server] = await ctx.mcpServers();
      const { VOCS_BOTS_URL: url, VOCS_BOTS_TOKEN: token } = server!.def.env!;
      const response = await fetch(url!, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ tool, args }) });
      expect(response.status).toBe(200);
      return response.json() as Promise<{ ok: boolean; text: string }>;
    };
    const adapter: HarnessAdapter = {
      id: 'claude', get busy() { return busy; }, workspaceWriterState: () => 'quiescent',
      start: async () => {
        // As Claude Code does on every start; `/goal` being on offer says nothing about one running.
        ctx.updateMeta({ harnessCommands: ['compact', 'goal'] });
        const instructions = await ctx.appInstructions?.();
        if (ctx.session().bot?.role === 'chat') {
          world.chatStarts.push(instructions ?? '');
          await world.chatOpening;
          if (world.chatRefuses) throw new Error(world.chatRefuses);
        } else {
          const refusal = await world.jobRefuses?.(ctx.session());
          if (refusal) throw new Error(refusal);
        }
        ctx.emit({ type: 'status', status: 'idle' });
      },
      send: async (input) => {
        // Claude Code would start a turn of its own for it later, and Pi would end this one: nobody could tell what was read when.
        if (busy) throw new Error('A message went into the middle of a turn.');
        const turn = ++turns;
        busy = true;
        ctx.emit({ type: 'status', status: 'running' });
        const meta = ctx.session();
        const chat = meta.bot?.role === 'chat';
        const refusal = world.promptRefuses?.(meta);
        if (refusal) {
          busy = false;
          ctx.emit({ type: 'status', status: 'idle' });
          throw new Error(refusal);
        }
        (chat ? world.chatTurns : world.jobTurns).push(input.text);
        const wrote = (file: string, content: string) => ctx.emit({ type: 'item.upsert', item: { id: `c_${++item}`, kind: 'tool', ts: Date.now(), name: 'Write', input: { file_path: file, content }, status: 'done' } });
        const ran = (command: string, output?: string, status: 'done' | 'error' = 'done') => ctx.emit({ type: 'item.upsert', item: { id: `c_${++item}`, kind: 'tool', ts: Date.now(), name: 'Bash', input: { command }, ...(output === undefined ? {} : { output }), status } });
        void Promise.resolve().then(() => (chat ? world.chat : world.job)({ text: input.text, meta, ctx, say, ran, wrote, call }))
          .then(() => { if (turn === turns) finish('completed'); }, (error: Error) => { if (turn === turns) finish('failed', error.message); });
      },
      interrupt: async () => { await world.interrupting; cut(); }, dispose: async () => { await world.interrupting; if (world.leavesOpen) busy = false; else cut(); },
      compact: async () => { await world.compacting; }, setModel: async () => undefined, setEffort: async () => undefined, setPermissionMode: async () => undefined, rewindToUserMessage: async () => { await world.rewinding; return true; }
    };
    return adapter;
  });

  // The manager and the service know each other; the service arrives second.
  const late: { service?: BotService } = {};
  const manager: SessionManager = new SessionManager({
    store, settings: { get: () => settings, update: async (patch: Partial<AppSettings>) => Object.assign(settings, patch) } as never, runtime: {} as never,
    analytics: { touchSession: vi.fn(), recordToolCall: vi.fn(), recordUsage: vi.fn(), recordTurn: vi.fn(), recordUserMessage: vi.fn(), recordSubagent: vi.fn(), recordUserInputs: vi.fn(), flush: vi.fn() } as never,
    getSecret: async () => undefined, pushEvent: vi.fn(), pushSessions: () => late.service?.onSessionsChanged(), notify, log: vi.fn(), disposeWaitMs: 20,
    get bots() { return late.service; }
  });
  // Before the world is there: the service looks as soon as it starts.
  const looks = { looking: over.looking };
  const github: World['github'] = {
    facts: vi.fn(async (target) => {
      await looks.looking?.();
      return 'url' in target ? prs.get(target.url) ?? null : [...prs.values()].find((pr) => pr.branch === target.branch) ?? null;
    }),
    mergedHeads: vi.fn(async () => null),
    preview: vi.fn(async (url) => {
      const pr = prs.get(url)!;
      return { head: pr.head!, branch: pr.branch!, base: pr.base!, drafts: { SQUASH: { title: 'Squash', body: '' } } };
    }),
    merge: vi.fn(async ({ url }, wanted) => {
      await world.lastLook;
      if (!wanted()) return { ok: false, output: 'It was taken back before it was sent.' };
      const pr = prs.get(url)!;
      git(repo, 'merge', '--squash', '-q', pr.head!);
      git(repo, 'commit', '-qm', `Squashed ${pr.number}`);
      prs.set(url, { ...pr, state: 'merged' });
      return { ok: true, url };
    }),
    // No check is required, so there is none to confirm.
    tested: vi.fn(async () => []), retest: vi.fn(async (url) => ({ ok: true, url })),
    pullRequests: vi.fn(async () => ({ prs: [], fetchedAt: 0 })), issues: vi.fn(async () => ({ issues: [], fetchedAt: 0 }))
  };
  const outlived: World['outlived'] = new Map();
  const signs: World['signs'] = new Map();
  const left: World['left'] = new Map();
  const unseen: World['unseen'] = new Set();
  const botStore = new BotStore(userData);
  // A job in the middle of something saves on after `close`, which in the app ends with the process. Here it would go
  // over what the test, or the next world in this folder, has put there since.
  let exited = false;
  const stir = { moves: 0, saving: 0 };
  botStore.update = async (change) => {
    if (exited) throw new Error('This world is closed.');
    stir.moves++;
    stir.saving++;
    try { return await (BotStore.prototype.update.call(botStore, change) as Promise<ReturnType<typeof change>>); } finally { stir.saving--; }
  };
  const log = vi.fn<Logger>();
  const routines = new RoutineScheduler(new RoutineStore(userData, log), { state: () => 'idle', deliver: vi.fn() }, log);
  const service = late.service = new BotService({
    userData, store: botStore, sessions: manager, settings: () => settings, compute: over.compute,
    routines,
    github, ...(over.runsFrom ? { runsFrom: over.runsFrom } : {}), serverPath: 'vocs-bots.mjs', notify, endStarted, openTabs: (id) => openTabs.get(id) ?? [], lastSign: (id) => { const at = signs.has(id) ? signs.get(id) : 1; return at === undefined ? undefined : { at, clear: !unseen.has(id) }; }, leftRunning: (id, since) => [...outlived.get(id) ?? [], ...since === Infinity ? [] : left.get(id) ?? []], otherProfiles: [path.join(dir, 'other-profile')], changed: vi.fn(), log, now: () => clock.now, waits: { settleMs: 5, continueMs: 40, batchMs: 5, pollMs: 40, retryMs: 10, pauseMs: 20, readMs: 50, stuckMs: 60_000, answerMs: 20_000, tidyMs: [5, 10, 20], limitMs: 10, ...over.waits }
  });
  manager.subscribe((env) => { stir.moves++; service.onEvent(env); });

  const world: World = {
    dir, repo, service, routines, manager, store, settings, notify, endProcesses, endStarted, openTabs, log, prs, github, clock, signs, left, outlived, unseen, chatTurns: [], jobTurns: [], chatStarts: [],
    get looking() { return looks.looking; }, set looking(wait) { looks.looking = wait; },
    chat: over.chat ?? (() => undefined),
    job: over.job ?? (({ say }) => say('Done.')),
    state: () => botStore.current,
    profile: (extra = {}) => ({
      name: 'Desktop Dev', role: 'Looks after the desktop app.', color: 'blue', harness: 'claude', projects: 'all', permissionMode: 'full-auto',
      merge: 'ask', proactivity: 'suggest', hours: { from: 0, to: 24 }, ...extra
    }),
    jobOf: (title) => {
      const found = world.service.snapshot().jobs.find((entry) => entry.title === title);
      if (!found) throw new Error(`No job ${title}`);
      return found;
    },
    sessionOf: (job, index = 0) => manager.get(job.sessionIds[index]!)!,
    items: (id) => manager.transcript(id),
    commit: async (cwd, name, text) => {
      await fs.writeFile(path.join(cwd, name), text);
      git(cwd, 'add', '--', name);
      git(cwd, 'commit', '-qm', `Change ${name}`);
      return git(cwd, 'rev-parse', 'HEAD');
    },
    openPr: (job, extra = {}) => {
      const number = prs.size + 1;
      const pr: PrFacts = {
        url: `https://github.com/o/r/pull/${number}`, number, state: 'open', head: git(repo, 'rev-parse', job.worktree!.branch), base: 'main', branch: job.worktree!.branch,
        checks: 'passed', merge: 'ready', conflicts: false, author: 'me', comments: [], ...extra
      };
      prs.set(pr.url, pr);
      return pr;
    },
    restart: async (over = {}) => {
      await world.close();
      return makeWorld({ dir, files: prs, clock, ...over });
    },
    close: async () => {
      await routines.stop();
      await service.close();
      await manager.stopAll();
      await manager.flushPendingPersists();
      exited = true;
      await botStore.flush();
    }
  };
  worlds.push(world);
  stirs.set(world, stir);
  await service.start();
  return world;
}

export async function closeWorlds(): Promise<void> {
  const dirs = new Set(worlds.map((world) => world.dir));
  for (const world of worlds.splice(0)) await world.close();
  for (const dir of dirs) {
    gone.add(dir);
    await removeTree(dir);
  }
}

/** Holds the first save that would make this change, and every one after it, as a slow disk does. */
export function holdSaves(world: World, what: (draft: BotState, before: Readonly<BotState>) => boolean): { reached: Promise<void>; release(): void } {
  const { store } = world.service['deps'];
  const update = store.update.bind(store);
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let held = false;
  vi.spyOn(store, 'update').mockImplementation(async (change) => {
    if (!held) {
      const draft = structuredClone(store.current) as BotState;
      change(draft);
      held = what(draft, store.current);
      if (held) reached.resolve();
    }
    if (held) await gate.promise;
    return update(change);
  });
  return { reached: reached.promise, release: () => gate.resolve() };
}

/** When the app last started a command, or one of them ended. */
let moved = 0;
subscribe('child_process', (message) => {
  moved = Date.now();
  (message as { process: ChildProcess }).process.once('exit', () => { moved = Date.now(); });
});

/**
 * Waits for something that takes the app several Git commands, one after the other. How long they take together is
 * up to the PC, so this gives up once nothing has moved for a while: no command started, and none ended. Or after a
 * minute, since something that fails can be tried again and again.
 */
export async function eventually(check: () => void): Promise<void> {
  const from = Date.now();
  for (;;) {
    try { check(); return; } catch (error) {
      if (Date.now() - Math.max(from, moved) > 8000 || Date.now() - from > 60_000) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** What the bots of this world are in the middle of, other than what the test itself holds up. */
function underWay({ service }: World, held: readonly string[]): string[] {
  const jobs = service['jobs'];
  const ids = [...jobs['lanes']['tails'].keys(), ...[...jobs['holds']].map(({ job }) => job)].filter((id) => !held.includes(id));
  // A worktree is opened for one job at a time, so that waits along with the job.
  const folders = held.length ? [] : jobs['repos']['tails'].keys();
  return [...ids, ...folders, ...jobs['pr']['targets']['tails'].keys(), ...service['wakes']['delivering'], ...service['lanes']['tails'].keys(), ...service['sync']['lanes']['tails'].keys()];
}

/**
 * Resolves once the bots have looked at everything and have nothing left to do: the moment to see that something did
 * not happen. The app is made to look at its jobs, as it does every minute, and then gets the time of its longest short
 * wait. That is one timer among its own, which run in the order they are due, so a slow PC can't put it first. If
 * anything was saved or changed, it starts over. `held`: jobs the test keeps from getting on, which can't be waited for.
 */
export async function quiet(world: World, { held = [] }: { held?: readonly string[] } = {}): Promise<void> {
  const { service } = world;
  const jobs = service['jobs'];
  const { settleMs, batchMs, retryMs, pauseMs } = service['ctx'].waits;
  const stir = stirs.get(world)!;
  const idle = () => eventually(() => expect({ underWay: underWay(world, held), saving: stir.saving }).toEqual({ underWay: [], saving: 0 }));
  const from = Date.now();
  for (;;) {
    await idle();
    const { moves } = stir;
    jobs.poll();
    // A turn that may still go on is looked at again and again, and so is a bot that could not be reached: at most this far apart.
    const longest = Math.max(settleMs * (jobs['finishedTurns'].size ? 20 : 1), batchMs, retryMs * (service['wakes']['trouble'].size ? 15 : 1), pauseMs);
    await new Promise((resolve) => setTimeout(resolve, longest + 1));
    await idle();
    if (stir.moves === moves) return;
    if (Date.now() - from > 60_000) throw new Error('The bots never came to rest.');
  }
}

/** A bot with its conversation, and a first message that starts one job. */
export async function withJob(world: World, title = 'Fix the flicker', profile: Partial<BotProfile> = {}, ask = `Please do this: ${title}`): Promise<{ botId: string; chat: string; job: BotJob }> {
  const bot = await world.service.create(world.profile(profile));
  const react = world.chat;
  world.chat = async (turn) => {
    if (turn.text.includes(ask)) expect(await turn.call('start_job', { project: 'repo', title, brief: `Brief for ${title}` })).toMatchObject({ ok: true });
    else await react(turn);
  };
  await world.manager.send(bot.chatSessionId!, { text: ask });
  await eventually(() => expect(world.jobOf(title).sessionIds.length).toBeGreaterThan(0));
  await eventually(() => expect(world.jobTurns.length).toBeGreaterThan(0));
  return { botId: bot.id, chat: bot.chatSessionId!, job: world.jobOf(title) };
}
