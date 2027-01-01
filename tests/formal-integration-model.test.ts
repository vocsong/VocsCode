/**
 * L3 formal check of who merges what (S19, Q10): a small model of the merge queue beside the real code. Real are
 * `JobPr`, `MergeQueue`, its saved operations, the review store and Stop all automation. Played are GitHub, the disk, the
 * clock and the rest of a job. fast-check picks every next step, so anything can come between any two: a bounded search
 * with a fixed seed, and no proof.
 *
 * The model knows only what the user and the bot did and what GitHub got. What has to hold:
 * One at a time: nothing goes to a repository's branch before it is known what became of the merge sent there before.
 * Cleared: what goes out is the commit and the target the bot last asked for, and nothing the user did since speaks against it.
 * Stopped or held: nothing goes out then. A click counts at once, and over a restart if it was saved.
 * Once: one that may have landed is not sent again, and none goes out more often than it was asked for.
 * Crash: each merge is on file before it goes out, and in the end the files say landed exactly if GitHub merged it.
 * Goes on: in the end, what may be merged is merged, or the user was asked.
 *
 * Left out: failed writes, unreadable files, checks that run or fail, usage limits, the queue switched off midway, a
 * second computer, and that GitHub doesn't pin the target. A merge that was on file but not sent when the app went counts
 * as the app's if somebody then merges that commit by hand: nobody can tell. It is taken as given that GitHub is done with a merge within
 * `SETTLES_MS`, and that the computer doesn't sleep between saving and sending one. Who goes first is checked in
 * `formal-merge-queue.test.ts`, and the real bots and Git in `merge-queue.test.ts`.
 *
 * A failure prints its seed and path, and the command that plays it again. SCHEDULE_TIMES='20' tries twenty times as many.
 */
import { act, branchName, commitOf, countAgain, folderOf, PROFILE, ROOT, use, type Outside } from './support/schedule/outside';
import { switchedOff } from './support/schedule/app';
import type { Picker } from './support/schedule/play';
import path from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { BotContext, Lanes, type BotsDeps } from '../src/main/bots/context';
import { JobPr, type JobPrHost } from '../src/main/bots/job-pr';
import type { BotState } from '../src/main/bots/store';
import type { PrFacts } from '../src/main/git/github';
import { SETTLES_MS } from '../src/main/integration/operations';
import { ReviewStore } from '../src/main/review/store';
import type { Bot, BotJob } from '../src/shared/bots';
import type { MergeOperation } from '../src/shared/merge-queue';
import type { GitMergeRequest, MergeCard, TranscriptItem } from '../src/shared/types';

const SEED = 20_270_101;
const JOBS = [0, 1, 2];
const MOST_STEPS = 3_000;
const { SCHEDULE_REPLAY: replay, SCHEDULE_TIMES: times = '1' } = process.env;

/**
 * `ask`: the bot calls it ready. `write`: the user writes to the bot, which has to decide again. `target moves`: somebody
 * pushes to it. `retarget`: the pull request goes elsewhere. `by hand`: the user merges it. `hear again`: GitHub's last
 * answer about it comes a second time. `time`: GitHub has had its time with everything it got.
 */
const EVENTS = ['ask', 'look', 'push', 'write', 'hold', 'let through', 'stop all', 'allow', 'target moves', 'retarget', 'by hand', 'hear again', 'crash', 'time'] as const;
type What = (typeof EVENTS)[number];
interface Happening { what: What; job: number; after: number }
/** What becomes of a merge that was sent. `lost`: GitHub does it, and no answer arrives, or one that says nothing. */
type Fate = 'yes' | 'no' | 'lost' | 'never arrives';
interface Scene { plan: readonly Happening[]; fates: readonly Fate[] }
/** What is broken on purpose, to see that it is noticed. */
type Change = (pr: JobPr) => void;

interface Pr { commits: number; base: string; merged?: { head: string; by: 'app' | 'hand' }; tested: string; retests: boolean }
interface Sent { job: number; head: string; target: string; at: number; landed: boolean; /** What became of it can be known. */ known: boolean }
interface Clearance { head: string; base: string; clicks: number }

const idOf = (job: number): string => `job_${job}`;
const numberOf = (id: string): number => Number(id.slice('job_'.length));
const urlOf = (job: number): string => `https://github.com/o/r/pull/${job + 1}`;
const jobAt = (url: string): number => Number(url.split('/').at(-1)) - 1;
/** Two folders of one repository: only the queue knows that they share a branch. */
const rootOf = (job: number): string => job === 1 ? path.join(ROOT, 'second-clone') : ROOT;

/** What outlives the app, and what the model remembers of it. */
class World implements Outside {
  app = { dead: false };
  readonly files = new Map<string, string>();
  readonly branches = JOBS.map(() => ({ commits: 1, sound: true }));
  readonly copies: Outside['copies'] = new Map();
  turn?: (label: string) => Promise<unknown>;
  now = Date.UTC(2027, 0, 1);
  bots: BotState;
  readonly cards: TranscriptItem[] = [];
  readonly prs: Pr[] = JOBS.map(() => ({ commits: 1, base: 'main', tested: 'main 0', retests: false }));
  /** Who moved which branch. */
  readonly moves: { base: string; by: 'app' | 'else' }[] = [];
  readonly sent: Sent[] = [];
  broken?: string;

  // The model.
  stopped = false;
  private stops = 0;
  private readonly held = JOBS.map(() => ({ on: false, saved: false, clicks: 0 }));
  /** Everything that takes back what the bot asked for. */
  private readonly clicks = JOBS.map(() => 0);
  private readonly asks = JOBS.map(() => ({ all: 0, open: [] as { clicks: number }[] }));
  private readonly cleared: (Clearance | undefined)[] = [];
  /** How many moves there were when the app last looked at a job's target. */
  readonly looked = JOBS.map(() => 0);
  /** Commits whose merge was on file when the app went, but had not gone out. Nobody can tell that from the files. */
  private readonly unsure = new Set<string>();

  constructor(private readonly fates: readonly Fate[]) {
    const at = this.now;
    const bot = { id: 'bot_1', name: 'Dev', merge: 'auto', chatSessionId: 'chat', createdAt: at, updatedAt: at } as unknown as Bot;
    const jobs = JOBS.map((job) => ({
      id: idOf(job), botId: bot.id, title: `Job ${job}`, brief: '', projectRoot: rootOf(job), createdAt: at, updatedAt: at, sessionIds: [], extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {},
      worktree: { path: folderOf(job), branch: branchName(job), base: null }, pr: { url: urlOf(job), number: job + 1, state: 'open', head: commitOf(job, 1), base: 'main', checks: 'passed', merge: 'ready', openedAt: at, headAt: at }
    } as unknown as BotJob));
    this.bots = { bots: [bot], jobs, events: [], pauses: [], restore: [], unread: [] } as unknown as BotState;
  }

  fail(rule: string): void { this.broken ??= rule; }
  headOf(job: number): string { return commitOf(job, this.prs[job]!.commits); }
  tip(base: string): string { return `${base} ${this.moves.filter((move) => move.base === base).length}`; }
  records(): MergeOperation[] {
    const text = [...this.files].find(([file]) => path.basename(file) === path.basename(new ReviewStore(PROFILE).file))?.[1];
    return text ? (JSON.parse(text) as { mergeOperations?: MergeOperation[] }).mergeOperations ?? [] : [];
  }
  facts(job: number): PrFacts {
    const pr = this.prs[job]!;
    return { url: urlOf(job), number: job + 1, state: pr.merged ? 'merged' : 'open', head: this.headOf(job), base: pr.base, checks: 'passed', merge: 'ready', conflicts: false, comments: [], ...(pr.merged ? { mergeCommit: `landed ${pr.merged.head}` } : {}) };
  }

  /** The bot, or the user, does this. `doing`: until the app has taken it in. */
  did(what: 'ask' | 'write' | 'hold' | 'let through' | 'stop all' | 'allow', job: number, doing: () => Promise<unknown>): void {
    const { stops } = this;
    const held = this.held[job]!;
    const { clicks } = held;
    const ask = { clicks: this.clicks[job]! };
    if (what === 'ask') { this.asks[job]!.all++; this.asks[job]!.open.push(ask); }
    if (what === 'write' || what === 'hold') this.clicks[job]!++;
    if (what === 'hold') Object.assign(held, { on: true, saved: false, clicks: clicks + 1 });
    // From here on a crash can leave either on file.
    if (what === 'let through') Object.assign(held, { saved: false, clicks: clicks + 1 });
    if (what === 'stop all') { this.stopped = true; this.stops++; }
    const { app } = this;
    doing().catch(() => undefined).then(() => {
      if (app.dead) return;
      if (what === 'ask') this.asks[job]!.open = this.asks[job]!.open.filter((other) => other !== ask);
      if (what === 'hold' && held.clicks === clicks + 1) held.saved = true;
      if (what === 'let through' && held.clicks === clicks + 1) held.on = false;
      if (what === 'allow' && this.stops === stops) this.stopped = false;
    }).catch(() => undefined);
  }

  /** The app is gone, and what it was asked with it. What the user said and was saved stays. */
  gone(): void {
    this.stopped = switchedOff(this);
    for (const { state, head } of this.records()) if (state === 'intent') this.unsure.add(head);
    for (const job of JOBS) {
      const saved = this.bots.jobs[job]!.mayMerge === false;
      if (this.held[job]!.on && this.held[job]!.saved && !saved) this.fail('A hold that was saved is gone after a crash');
      Object.assign(this.held[job]!, { on: saved, saved });
      this.asks[job]!.open = [];
      this.cleared[job] = undefined;
    }
  }

  /** GitHub is asked about it. `own`: by the job itself, which is where the bot's word gets its commit. */
  read(job: number, own: boolean): PrFacts {
    const pr = this.prs[job]!;
    const head = this.headOf(job);
    const ask = this.asks[job]!.open[0];
    const clear = this.cleared[job];
    if (own && ask) this.cleared[job] = { head, base: pr.base, clicks: ask.clicks };
    // The app has seen that it changed. Even if it changes back, the bot has to ask again.
    else if (own && (clear?.head !== head || clear.base !== pr.base)) this.cleared[job] = undefined;
    for (const one of this.sent) if (one.job === job && (pr.merged || one.head !== head || this.now - one.at >= SETTLES_MS)) one.known = true;
    return this.facts(job);
  }

  /** Why the model lets nothing of this job go out. */
  against(job: number): string | undefined {
    const clear = this.cleared[job];
    return this.stopped ? 'after Stop all automation' : this.held[job]!.on ? 'while it was held' : !clear ? 'although nobody had asked since the app started' : clear.clicks !== this.clicks[job] ? 'although it was taken back' : undefined;
  }

  /** In this moment the merge goes out. */
  send({ url, head, base }: GitMergeRequest): { one: Sent; fate: Fate } {
    const job = jobAt(url);
    const clear = this.cleared[job];
    const against = this.against(job);
    if (against) this.fail(`A merge went out ${against}`);
    else if (clear && (clear.head !== head || clear.base !== base)) this.fail('A merge went out for another commit or target than was asked for');
    const before = this.sent.filter((other) => other.job === job);
    if (before.some((other) => other.landed || !other.known)) this.fail('A merge that may have landed was sent again');
    if (this.sent.some((other) => other.target === base && !other.known)) this.fail('Two merges into one branch at once');
    if (this.moves.slice(this.looked[job]).some((move) => move.base === base && move.by === 'app')) this.fail('A merge went out on a target the app had just moved');
    if (before.length >= this.asks[job]!.all) this.fail('A merge went out more often than it was asked for');
    if (!this.records().some((entry) => entry.state === 'intent' && entry.url === url && entry.head === head)) this.fail('A merge went out before it was on file');
    const one: Sent = { job, head, target: base, at: this.now, landed: false, known: false };
    return { one, fate: this.fates[this.sent.push(one) - 1] ?? 'yes' };
  }

  merge(job: number, by: 'app' | 'hand'): void {
    const pr = this.prs[job]!;
    pr.merged = { head: this.headOf(job), by };
    this.moves.push({ base: pr.base, by: by === 'app' ? 'app' : 'else' });
  }

  /** All is quiet, and GitHub was asked about everything. */
  atRest(): void {
    for (const job of JOBS) {
      const pr = this.prs[job]!;
      const own = this.records().filter((entry) => entry.jobId === idOf(job));
      const landed = own.filter(({ state }) => state === 'landed');
      const saved = this.bots.jobs[job]!;
      if (own.some(({ state }) => state === 'intent' || state === 'unclear')) this.fail('A merge is still open on file in the end');
      if (pr.merged?.by === 'app' && landed.length !== 1) this.fail('A merge was lost: GitHub did it, and the files do not say so');
      if (landed.length > 1 || landed.some(({ head }) => head !== pr.merged?.head || !this.unsure.has(head) && !this.sent.some((one) => one.head === head))) this.fail('A merge was invented: the files say landed, and it did not');
      if (this.sent.filter((one) => one.job === job).some((one) => own.filter(({ head }) => head === one.head).length < this.sent.filter((other) => other.job === job && other.head === one.head).length)) this.fail('A merge that went out is missing from the files');
      if (!!pr.merged !== (saved.ended?.outcome === 'landed')) this.fail('The job does not say what GitHub did');
      if (!pr.merged && !this.against(job) && this.cleared[job]?.head === this.headOf(job) && this.cleared[job]?.base === pr.base && !saved.mergeRequest?.cardId) this.fail('One that may be merged was left lying, and nobody was asked');
    }
  }
}

/** One run of the app. */
class App {
  readonly pr: JobPr;
  ready = false;
  private readonly run = { dead: false };
  private readonly store = new ReviewStore(PROFILE);
  private readonly lanes = new Lanes();
  private readonly ctx: BotContext;
  private readonly heard = new Map<number, { facts: PrFacts; sent: number }>();

  constructor(private readonly world: World, change?: Change) {
    world.app = this.run;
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
    const sessions = {
      get: (id: string) => id === 'chat' ? { id } : undefined, transcript: async () => world.cards, resolveMergeCard: () => undefined,
      postCard: (_chat: string, { text, mergeRequest }: { text: string; mergeRequest: MergeCard }) => { const id = `card ${world.cards.length}`; world.cards.push({ kind: 'info', id, ts: world.now, text, mergeRequest } as unknown as TranscriptItem); return id; }
    };
    this.ctx = new BotContext({ userData: PROFILE, store, sessions, github: this.github(), notify: () => undefined, changed: () => undefined, log: () => undefined, now: () => world.now } as unknown as BotsDeps);
    const host: JobPrHost = {
      lanes: this.lanes, lane: (id, _what, work) => { this.lanes.run(id, work).catch(() => undefined); }, warn: () => () => undefined,
      tell: (_news, edit) => this.ctx.update((draft) => { edit?.(draft); }),
      unheard: () => [], unread: () => false, outdated: () => false, openJobs: () => this.open(), isBusy: () => false, reports: () => false, isWorking: () => false, hasWork: () => false, isStopUnsaved: () => false, settleStops: async () => undefined,
      reviews: () => ({ store: this.store, blocks: () => false, beforeMerge: (id, { base }) => this.beforeMerge(numberOf(id), base) }),
      end: (id, outcome, summary) => this.ctx.editJob(id, (draft) => { draft.ended = { outcome, summary, at: world.now }; })
    };
    this.pr = new JobPr(this.ctx, host);
    change?.(this.pr);
  }

  private open(): BotJob[] { return this.ctx.state.jobs.filter((job) => !job.ended); }

  /** As `BotService.start` and `BotJobs.recover` do. */
  async start(): Promise<void> {
    await this.store.load();
    if (!this.pr.queue.on) await this.pr.queue.set(true);
    await this.pr.tidyQueue();
    this.ready = true;
    this.look();
  }
  end(): void { this.ready = false; this.run.dead = true; }
  /** As `BotJobs.poll` does. */
  look(): void { for (const { id } of this.open()) void this.lanes.run(id, () => this.pr.syncPr(id)).catch(() => undefined); }

  happen(what: Exclude<What, 'crash' | 'time' | 'target moves' | 'push' | 'retarget' | 'by hand'>, job: number): void {
    const { world, pr, ctx } = this;
    const id = idOf(job);
    switch (what) {
      case 'ask': world.did(what, job, () => pr.requestMerge(id, 'Done.')); break;
      case 'write': world.did(what, job, async () => { pr.touch(id); }); break;
      // As `BotJobs.askFirst` and `letThrough` do.
      case 'hold': world.did(what, job, () => { pr.touch(id); return ctx.editJob(id, (draft) => { draft.mayMerge = false; }); }); break;
      case 'let through': world.did(what, job, async () => {
        await ctx.editJob(id, (draft) => { draft.mayMerge = true; });
        if (ctx.job(id).mergeRequest) void this.lanes.run(id, () => pr.syncPr(id)).catch(() => undefined);
      }); break;
      case 'stop all': world.did(what, job, () => ctx.automation.stopAll()); break;
      case 'allow': world.did(what, job, () => ctx.automation.allow()); break;
      case 'look': this.look(); break;
      case 'hear again': {
        const last = this.heard.get(job);
        // An answer from before the merge went out says nothing about it, and the app never uses one for that.
        if (last && last.sent === world.sent.length) void pr.queue.saw(id, last.facts).catch(() => undefined);
        break;
      }
    }
  }

  private github() {
    const { world } = this;
    return {
      facts: async (target: { url: string } | { root: string; branch: string }) => {
        const own = 'branch' in target;
        const job = own ? JOBS.find((at) => branchName(at) === target.branch)! : jobAt(target.url);
        const heard = await act(`github: read ${job}`, () => ({ facts: world.read(job, own), sent: world.sent.length }));
        this.heard.set(job, heard);
        return heard.facts;
      },
      preview: (url: string) => act(`github: preview ${jobAt(url)}`, () => this.preview(url)),
      merge: async (request: GitMergeRequest, wanted: () => boolean) => {
        const job = jobAt(request.url);
        const { turn } = world;
        const seen = await act(`github: preview ${job} once more`, () => this.preview(request.url));
        if ('error' in seen || seen.head !== request.head || seen.base !== request.base) return { ok: false, output: 'It changed.' };
        if (!wanted()) return { ok: false, output: 'It was taken back before it was sent.' };
        const { one, fate } = world.send(request);
        // From here on it is GitHub's, whether or not the app is still there.
        const arrives = (async () => {
          await turn?.(`github: merge ${job} arrives`);
          const pr = world.prs[job]!;
          const does = fate !== 'no' && fate !== 'never arrives' && !pr.merged && world.headOf(job) === request.head;
          if (does) { world.merge(job, 'app'); one.landed = true; }
          return does;
        })();
        if (fate === 'lost' || fate === 'never arrives') return act(`github: no answer about ${job}`, () => ({ ok: false, output: 'Incomplete response.' }));
        const ok = await arrives;
        // The app that asked is gone, and the next one never hears of it.
        if (this.run.dead) return new Promise<never>(() => undefined);
        return act(`github: answer about ${job}`, () => { if (ok) one.known = true; return ok ? { ok, commit: `landed ${request.head}` } : { ok, output: 'GitHub refused it.' }; });
      }
    };
  }
  private preview(url: string) {
    const job = jobAt(url);
    const pr = this.world.prs[job]!;
    return pr.merged ? { error: 'Only open pull requests can be merged.' } : { head: this.world.headOf(job), base: pr.base, branch: branchName(job), drafts: { SQUASH: { title: 'T', body: '' } } };
  }

  /** A review that is done. After its target has moved, GitHub tests the two together first. */
  private async beforeMerge(job: number, base: string) {
    const { world } = this;
    const pr = world.prs[job]!;
    const tip = await act(`git: where ${base} is, for ${job}`, () => { world.looked[job] = world.moves.length; return world.tip(base); });
    if (pr.tested === tip) return {};
    if (!pr.retests) {
      pr.retests = true;
      void world.turn?.(`github: test ${job} again`).then(() => { pr.retests = false; pr.tested = world.tip(pr.base); });
    }
    return { wait: 'It is being brought up to date.', keeps: true };
  }
}

interface Played { order: string[]; sent: number; landed: number; /** Merges on their way as the app went. */ cut: number; broken?: string }
const settled = () => new Promise<void>((resolve) => { setImmediate(resolve); });

async function play(picker: Picker, { plan, fates }: Scene, change?: Change): Promise<Played> {
  countAgain();
  const world = new World(fates);
  use(world);
  const order: string[] = [];
  const counted = new Map<string, number>();
  let cut = 0;
  const begin = (): App => { const next = new App(world, change); next.start().catch((error: unknown) => { world.fail(`The app did not start: ${String(error)}`); }); return next; };
  let app = begin();
  const happen = ({ what, job }: Happening) => {
    const pr = world.prs[job]!;
    world.now += 1000;
    if (what === 'crash') { cut += world.sent.filter(({ known }) => !known).length; app.end(); world.gone(); app = begin(); }
    else if (what === 'time') { world.now += SETTLES_MS; app.look(); }
    else if (what === 'target moves') world.moves.push({ base: pr.base, by: 'else' });
    else if (what === 'push' || what === 'retarget' || what === 'by hand') {
      if (pr.merged) return;
      if (what === 'push') pr.commits++;
      else if (what === 'retarget') pr.base = pr.base === 'main' ? 'next' : 'main';
      else world.merge(job, 'hand');
    } else app.happen(what, job);
  };
  try {
    for (let step = 0; !app.ready; step++) { await settled(); if (step > 20) throw new Error('The app did not start.'); }
    world.turn = (label) => {
      const count = (counted.get(label) ?? 0) + 1;
      counted.set(label, count);
      const name = `${label} (${count})`;
      return picker.schedule(Promise.resolve(), name).then(() => { order.push(name); });
    };
    let [next, waited, offered, rounds, unchanged, same] = [0, 0, false, 0, 0, ''];
    for (let step = 0; !world.broken; step++) {
      await settled();
      if (world.broken) break;
      if (step >= MOST_STEPS) { world.fail('It never came to rest'); break; }
      const event = plan[next];
      const quiet = !picker.count();
      if (!event && quiet) {
        // GitHub has had its time, and the app looks, until nothing changes any more.
        const now = JSON.stringify([world.prs, world.sent, world.records()]);
        unchanged = now === same ? unchanged + 1 : 0;
        // One that gives up its turn is only noticed the next time.
        if (unchanged > 2) { world.atRest(); break; }
        if (++rounds > 40) { world.fail('It never came to rest'); break; }
        same = now;
        happen({ what: 'time', job: 0, after: 0 });
        continue;
      }
      // While something is on its way, no minutes pass: every call ends before that.
      if (event && !offered && (event.what === 'time' ? quiet : waited >= event.after || quiet) && (app.ready || event.what === 'crash')) {
        offered = true;
        void world.turn(`happens: ${event.what} ${event.job}`).then(() => { [next, waited, offered] = [next + 1, 0, false]; happen(event); });
      }
      waited++;
      if (picker.count()) await picker.waitOne();
    }
    return { order, sent: world.sent.length, landed: world.prs.filter(({ merged }) => merged?.by === 'app').length, cut, ...(world.broken ? { broken: world.broken } : {}) };
  } finally {
    world.app.dead = true;
    use(undefined);
  }
}

const happens = (what: What | readonly What[], after: number, job: number | readonly number[] = JOBS): fc.Arbitrary<Happening> =>
  fc.record({ what: typeof what === 'string' ? fc.constant(what) : fc.constantFrom(...what), job: typeof job === 'number' ? fc.constant(job) : fc.constantFrom(...job), after: fc.nat(after) });
const asks = JOBS.map((job) => happens('ask', 5, job));

// One merge alone takes about 15 steps, and three with their new tests about 120.
const SCENES: Record<string, { runs: number; plan: fc.Arbitrary<Happening[]> }> = {
  'a crash at any moment': { runs: 250, plan: fc.tuple(...asks, happens('crash', 60), happens(['ask', 'look', 'hear again', 'crash'], 30), happens(['ask', 'time'], 30), happens(['ask', 'crash', 'by hand'], 30)) },
  'a stop or a hold comes late': { runs: 250, plan: fc.tuple(...asks, happens(['stop all', 'hold', 'write'], 60), happens(['ask', 'allow', 'let through', 'look'], 20), happens(['stop all', 'hold', 'crash', 'ask', 'allow'], 20)) },
  'the pull request or its target moves': { runs: 250, plan: fc.tuple(...asks, happens(['push', 'retarget', 'target moves', 'by hand'], 50), happens(['ask', 'look', 'push', 'retarget'], 20), happens(['ask', 'by hand', 'target moves', 'hear again'], 20)) },
  'anything at any time': { runs: 350, plan: fc.tuple(happens('ask', 5), happens('ask', 20), fc.array(happens(['ask', ...EVENTS], 25), { minLength: 2, maxLength: 12 })).map(([one, other, more]) => [one, other, ...more]) }
};

interface Found extends Scene { rule: string; order: string[]; at: string }
async function search(name: string, { change, rule, at, runs, each }: { change?: Change; /** Only this one counts. */ rule?: string; at?: string | undefined; runs?: number; each?: (played: Played) => void } = {}): Promise<Found | undefined> {
  let last: Omit<Found, 'at'> | undefined;
  const [seed = '', ...rest] = at?.split(':') ?? [];
  if (at && (!/^-?\d+$/.test(seed) || !rest.length)) throw new Error('SCHEDULE_REPLAY has to be seed:path, as the failure printed it.');
  const scene = SCENES[name]!;
  const fates = fc.array(fc.constantFrom<Fate>('yes', 'yes', 'no', 'lost', 'never arrives'), { maxLength: 5 });
  const result = await fc.check(fc.asyncProperty(fc.scheduler(), scene.plan, fates, async (picker, plan, became) => {
    const played = await play(picker as Picker, { plan, fates: became }, change);
    each?.(played);
    if (!played.broken || rule && played.broken !== rule) return;
    // The last one that fails is the shortest one found.
    last = { rule: played.broken, plan, fates: became, order: played.order };
    throw new Error(played.broken);
  }), { numRuns: runs ?? scene.runs, ...(at ? { seed: Number(seed), path: rest.join(':'), endOnFailure: true } : { seed: SEED }) });
  if (!result.failed) return undefined;
  if (!last) throw result.errorInstance;
  return { ...last, at: `${result.seed}:${result.counterexamplePath}` };
}

function explain(name: string, { rule, at, plan, fates, order }: Found): string {
  const run = `npx vitest run tests/formal-integration-model.test.ts -t "${name}"`;
  return [
    `${rule}.`, `seed:path ${at}`, '', 'Play it again:',
    `  PowerShell  $env:SCHEDULE_REPLAY='${at}'; ${run}; $env:SCHEDULE_REPLAY=$null`,
    `  bash        SCHEDULE_REPLAY='${at}' ${run}`, '',
    `What happened: ${plan.map(({ what, job, after }) => `${what} ${job} after ${after}`).join(', ')}`, `What became of the merges: ${fates.join(', ') || 'yes'}`,
    'In this order:', ...order.map((step) => `  ${step}`)
  ].join('\n');
}

describe('the merge queue beside its model', () => {
  it.each(Object.keys(SCENES))('%s', async (name) => {
    const seen = { sent: 0, landed: 0, cut: 0 };
    const runs = SCENES[name]!.runs * Number(times);
    const found = await search(name, { at: replay, runs, each: ({ sent, landed, cut }) => { seen.sent += sent; seen.landed += landed; seen.cut += cut; } });
    if (found) expect.fail(explain(name, found));
    // Otherwise the rules had nothing to judge.
    if (!replay) expect(seen.landed).toBeGreaterThan(runs / 2);
    if (!replay && name === 'a crash at any moment') expect(seen.cut).toBeGreaterThan(runs / 20);
  }, 60_000 * Number(times));
});

describe('a version that is broken on purpose', () => {
  const neverAsks: Change = ({ queue: { operations } }) => { operations.reconcile = async ({ id }) => { await operations.settle(id, { state: 'failed' }); return 'failed'; }; };
  const broken: [what: string, scene: string, rule: string, change: Change][] = [
    ['forgets merges it got no answer about', 'a crash at any moment', 'A merge is still open on file in the end', (pr) => { pr.queue.operations.open = () => []; }],
    ['lets everybody go at once', 'the pull request or its target moves', 'A merge went out on a target the app had just moved', (pr) => { pr.queue['turns'].arrive = () => ({ run: (work) => work(), leave: () => undefined }); }],
    ['takes no answer for a no', 'anything at any time', 'Two merges into one branch at once', neverAsks],
    ['takes no answer for a no', 'anything at any time', 'A merge that may have landed was sent again', neverAsks],
    ['takes no answer for a no', 'a crash at any moment', 'A merge was lost: GitHub did it, and the files do not say so', neverAsks],
    ['does not write a merge down first', 'a crash at any moment', 'A merge went out before it was on file', (pr) => { pr.queue.operations.begin = async (what) => ({ v: 1, id: 'merge_x', action: 'merge', state: 'intent', at: 0, ...what }); }],
    ...['after Stop all automation', 'while it was held', 'although it was taken back'].map((when): (typeof broken)[number] => ['does not ask again right before it sends', 'a stop or a hold comes late', `A merge went out ${when}`, (pr) => {
      const send = pr.queue['send'].bind(pr.queue);
      pr.queue['send'] = (item, out) => send(item, out, () => true);
    }]),
    ['sends whatever commit is there now', 'the pull request or its target moves', 'A merge went out for another commit or target than was asked for', (pr) => {
      const ready = pr['readyMerge'].bind(pr);
      pr['readyMerge'] = async (_head, _base, url) => { const seen = await pr['ctx'].deps.github.preview(url); return 'error' in seen ? seen.error : ready(seen.head, seen.base, url); };
    }],
    ['sends one again by itself', 'anything at any time', 'A merge went out more often than it was asked for', (pr) => {
      const enter = pr.queue.enter.bind(pr.queue);
      pr.queue.enter = async (wish) => ({ ...await enter(wish), failed: () => undefined });
    }]
  ];

  it.each(broken)('%s, in %s: %s. It can be played again, and the real code does it right', async (_what, scene, rule, change) => {
    const found = await search(scene, { change, rule });
    if (!found) expect.fail('Not found');
    const again = await search(scene, { change, rule, at: found.at });
    expect(again?.order).toEqual(found.order);
    expect(await search(scene, { at: found.at })).toBeUndefined();
  }, 60_000);
});
