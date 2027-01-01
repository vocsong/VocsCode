/**
 * Reviews the user asks for outside a bot's job: a session's change, one of their own commits, or files as they are
 * now. Each starts with one click for that one change and is over with its report: nothing is repaired, sent on or
 * started again by itself. The reviewer is the one jobs have, from `run.ts`.
 */
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { byCodeUnit } from '../../shared/compare';
import { botProjects, type Bot } from '../../shared/bots';
import { OWN_LIMITS, OWN_REVIEWS, type LeftOut, type OwnFacts, type OwnQuote, type OwnRequest, type OwnReview, type OwnRunner, type OwnWhat } from '../../shared/own-review';
import { criteriaOf, criterionId, isLiveReview, REVIEW_AXES, type DeliveryScope, type ReviewAttempt, type ReviewState } from '../../shared/review';
import { harnessShort } from '../../shared/session-title';
import type { SessionEvent, SessionMeta } from '../../shared/types';
import { Lanes, type BotContext } from '../bots/context';
import type { BotLimits } from '../bots/limits';
import { checkoutState, isAncestor, projectBase } from '../bots/worktrees';
import { git, gitRoot } from '../git/exec';
import type { ReviewContext } from '../harness/types';
import { redactSecrets } from '../log';
import { errorMessage } from '../util/async';
import { rmrf } from '../util/fs';
import { samePath } from '../util/paths';
import { movedBefore } from './base';
import { commitTaken, maySecret, plainFiles, sort, take, type Taken } from './files';
import type { Report } from './report';
import { resolveRoleSession, type RoleSession } from './roles';
import { askedOf, assistantModel, cutRun, hear, reviewerOn, reviewOf, ReviewRunner, saveResult, type Ending, type Reviewer, type Run } from './run';
import { TARGET_MOVED, type ReviewService } from './service';
import { describeChange, ReviewCopies, ReviewHeld, tree } from './snapshot';
import { ReviewStore } from './store';

const KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const MOST_LEFT_OUT = 500;
const LIMITED = 'A usage limit is reached. Try again once it resets.';
const STOPPED = 'You stopped it.';
const RESTARTED = 'Vocs Code closed during this review. Start it again if you still want it.';
const newId = (prefix: string): string => `${prefix}_${randomBytes(6).toString('hex')}`;
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const short = (sha: string): string => sha.slice(0, 8);
const some = (names: readonly string[]): string => `${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}`;

/** What exactly would be reviewed. */
interface Subject { title: string; head: string; mergeBase: string; target: { name: string; sha: string }; taken?: Taken }
interface Assessed { quote: OwnQuote; root: string; subject?: Subject; role?: Reviewer; runs: string }
interface OwnRun extends Run { scopeId: string }
type OwnScope = DeliveryScope & { own: OwnFacts };
const isOwn = (scope: DeliveryScope): scope is OwnScope => !!scope.own;

/** Everything that decides who gets the code. */
const goesWith = (role: Reviewer): string => digest([role.harness, askedOf(role), role.piRuntime, role.goesTo]);

export class OwnReviews {
  readonly store: ReviewStore;
  private readonly copies: ReviewCopies;
  private readonly runner: ReviewRunner;
  private readonly snapshots: string;
  private readonly lanes = new Lanes();
  private run?: OwnRun | undefined;
  /** What each review is about no longer is so, and in which way. */
  private readonly changed = new Map<string, string>();
  private readonly lost = new Set<string>();
  /** Those the user stopped, from the click on: saving that takes a moment, and none of them may start in it. */
  private readonly stopped = new Set<string>();
  private readonly seen = new Map<string, string>();
  private timer?: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly ctx: BotContext, private readonly limits: BotLimits, private readonly jobs: Pick<ReviewService, 'isRunning' | 'elsewhere' | 'soon'>) {
    const { userData, log } = ctx.deps;
    this.store = new ReviewStore(userData, log, true);
    this.copies = new ReviewCopies(userData);
    this.runner = new ReviewRunner(ctx, this.copies, () => this.closed);
    this.snapshots = path.join(userData, 'review-snapshots');
    jobs.elsewhere = () => !!this.run;
  }

  private warn(what: string) { return (error: unknown) => this.ctx.deps.log('warn', `own reviews: ${what}: ${errorMessage(error)}`); }

  private async update<T>(change: (draft: ReviewState) => T): Promise<T> {
    const result = await this.store.update(change);
    this.ctx.deps.changed();
    return result;
  }

  /** For what reviews cost. */
  get saved(): Readonly<ReviewState> { return this.store.current; }
  private get scopes(): OwnScope[] { return this.store.current.scopes.filter(isOwn); }
  private attemptsOf(scopeId: string): ReviewAttempt[] { return this.store.current.attempts.filter((attempt) => attempt.scopeId === scopeId); }
  private live(sessionId: string): OwnScope | undefined { return this.scopes.find(({ id, own }) => own.sessionId === sessionId && this.attemptsOf(id).some(isLiveReview)); }

  // ---- starting and ending with the app -------------------------------------------------------

  /** Picks up what the last run left. Nothing of that is started again. */
  async start(): Promise<void> {
    await this.store.load();
    await rmrf(this.snapshots).catch(this.warn('left-over files'));
    const { sessions } = this.ctx.deps;
    for (const meta of sessions.list()) if (meta.bot?.botId === OWN_REVIEWS && !meta.archived) await sessions.archiveForBot(meta.id).catch(this.warn(`${meta.id} of the last run`));
    if (this.store.problem) return;
    const { attempts } = this.store.current;
    await this.copies.clear(attempts.map(({ id }) => id)).catch(this.warn('left-over copies'));
    if (attempts.some(isLiveReview)) await this.update((draft) => {
      const at = this.ctx.now();
      for (const attempt of draft.attempts) if (isLiveReview(attempt)) Object.assign(attempt, { status: 'interrupted', detail: RESTARTED, endedAt: at });
      for (const operation of draft.operations) if (operation.state === 'intent') Object.assign(operation, { state: 'held', detail: RESTARTED, settledAt: at });
    });
    for (const { id, report } of attempts) if (report && await this.store.kept(report) === undefined) this.lost.add(id);
    const old = this.scopes.filter(({ own, updatedAt }) => !sessions.get(own.sessionId) && this.ctx.now() - updatedAt > KEEP_MS);
    await this.store.forget(old.map(({ id }) => id));
    this.soon();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.run?.halt.abort();
    this.run?.end?.({ status: 'failed' });
  }

  // ---- showing --------------------------------------------------------------------------------

  views(): OwnReview[] {
    const { candidates, findings } = this.store.current;
    return this.scopes.map(({ id, target, createdAt, briefs, own }) => {
      const attempts = this.attemptsOf(id);
      const texts = briefs[0]?.criteria ?? [];
      const rounds = attempts.flatMap((attempt) => {
        const candidate = candidates.find((entry) => entry.id === attempt.candidateId);
        if (!candidate) return [];
        const { v: _v, scopeId: _scope, candidateId: _candidate, criteria, generation: _generation, manifest: _manifest, report: _report, corrected: _corrected, limited: _limited, replaces: _replaces, builderModel: _builder, createdAt: _created, ...shown } = attempt;
        return [{
          ...shown, ...(criteria ? { criteria: criteria.map((entry) => ({ ...entry, text: texts.find((_, at) => criterionId(at) === entry.id) ?? '' })) } : {}), head: candidate.head, target: candidate.target,
          ...(this.lost.has(attempt.id) ? { unverifiable: true } : {}), findings: findings.filter(({ attemptId }) => attemptId === attempt.id).map(({ v: _version, attemptId: _attempt, ...finding }) => finding)
        }];
      });
      const { sessionId, kind, plain, title, files, leftOut, runs, hidden } = own;
      const outdated = this.changed.get(id);
      return {
        id, sessionId, kind, plain, title, leftOut, runs, createdAt, rounds, ...(files ? { files } : {}), ...(hidden ? { hidden } : {}), ...(target ? { target } : {}), ...(outdated ? { outdated } : {}),
        axes: REVIEW_AXES.map((axis) => { const attempt = attempts.find((entry) => entry.axis === axis); return { axis, ...(attempt ? { id: attempt.id } : { why: 'No criteria were given to check it against.' }) }; })
      };
    });
  }

  /** Sessions did something, or the user looks at one: what was reviewed there may not be that any more. */
  soon(): void {
    if (this.timer || this.closed || this.store.problem || !this.scopes.length) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.follow().catch(this.warn('look')); }, this.ctx.waits.settleMs);
    this.timer.unref?.();
  }

  private async follow(): Promise<void> {
    for (const sessionId of new Set(this.scopes.map(({ own }) => own.sessionId))) {
      const meta = this.ctx.deps.sessions.get(sessionId);
      const now = meta && `${meta.status} ${meta.updatedAt}`;
      if (!meta || meta.archived || this.seen.get(sessionId) === now || !this.ctx.settled(meta)) continue;
      this.seen.set(sessionId, now ?? '');
      await this.recheck(sessionId);
    }
  }

  async recheck(sessionId: string): Promise<void> { for (const scope of this.scopes.filter(({ own }) => own.sessionId === sessionId).slice(-5)) await this.compare(scope); }

  /** Compares what was reviewed with what is there, by content. */
  private async compare({ id, own }: OwnScope): Promise<void> {
    const before = this.changed.get(id);
    const now = await this.difference(id, own).catch((error: unknown) => { this.warn(id)(error); return 'The app can’t tell whether this has changed since.'; });
    if (now) this.changed.set(id, now); else this.changed.delete(id);
    if (now !== before) this.ctx.deps.changed();
  }

  private async difference(id: string, { kind, root, files = [] }: OwnFacts): Promise<string | undefined> {
    if (kind === 'files') {
      const { digests, leftOut } = await take(root, files.map((file) => file.path));
      const other = [...files.filter((file) => { const now = digests.find((entry) => entry.path === file.path); return !now || now.sha256 !== file.sha256; }).map((file) => file.path), ...leftOut.map((file) => file.path)];
      return other.length ? `Changed since the review began: ${some([...new Set(other)])}. This is about the files as they were.` : undefined;
    }
    const head = this.store.current.candidates.find((entry) => entry.scopeId === id)?.head ?? '';
    const now = await git(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (now.code !== 0) throw new Error('Git can’t read the branch');
    if (kind === 'commit') return await isAncestor(root, head, now.stdout.trim()) ? undefined : 'This commit is not in the branch any more.';
    return now.stdout.trim() === head ? undefined : `The branch is at another commit now. This is about ${short(head)}.`;
  }

  // ---- what a click would do ------------------------------------------------------------------

  /** Only a session of the user's own. */
  private session(id: string): SessionMeta {
    const meta = this.ctx.deps.sessions.get(id);
    if (!meta || meta.bot || meta.archived) throw new Error('This can only be asked for in an open session of your own.');
    return meta;
  }

  /** The bots that look after this project, never one of another. */
  private bots({ config }: SessionMeta): Bot[] {
    const { folders } = this.ctx.deps.settings();
    return this.ctx.state.bots.filter((bot) => !bot.archived && botProjects(bot, folders).some((root) => samePath(root, config.projectRoot)));
  }

  private async role(meta: SessionMeta, on: OwnRunner, root: string): Promise<{ role: Reviewer; runs: string }> {
    const settings = this.ctx.deps.settings();
    const roots = [root, meta.config.projectRoot] as const;
    if (on.kind === 'bot') {
      const bot = this.bots(meta).find(({ id }) => id === on.botId);
      if (!bot) throw new ReviewHeld('This bot does not look after this project.');
      return { role: await reviewerOn(settings, resolveRoleSession('standards', {}, bot, settings), { who: bot.name, roots }), runs: `${bot.name}’s settings` };
    }
    const { harness, piRuntime } = meta.config;
    const model = meta.config.model ?? meta.activeModel;
    const effort = meta.activeEffort ?? (meta.config.effort === null ? undefined : meta.config.effort ?? settings.defaultEffort);
    const role: RoleSession = { harness, ...(model ? { model } : {}), ...(effort ? { effort } : {}), source: { harness: 'session', model: model ? 'session' : 'none', effort: !effort ? 'none' : meta.activeEffort || meta.config.effort ? 'session' : 'app' } };
    return { role: await reviewerOn(settings, role, { who: 'This session', roots, piRuntime }), runs: 'this session’s settings' };
  }

  async quote(sessionId: string, what?: OwnWhat, on?: OwnRunner): Promise<OwnQuote> { return (await this.assess(sessionId, what, on)).quote; }

  private async assess(sessionId: string, what?: OwnWhat, on?: OwnRunner): Promise<Assessed> {
    const meta = this.session(sessionId);
    const checkout = await gitRoot(meta.cwd);
    const root = checkout ?? meta.cwd;
    const quote: OwnQuote = {
      plain: !checkout, root, commits: [], files: [], leftOut: [], ...(what ? { what } : {}),
      runners: [{ runner: { kind: 'session' }, name: `This session · ${harnessShort(meta.config.harness)}` }, ...this.bots(meta).map((bot) => ({ runner: { kind: 'bot' as const, botId: bot.id }, name: `${bot.name} · ${harnessShort(bot.harness)}` }))]
    };
    const done: Assessed = { quote, root, runs: '' };
    const held = (reason: string): Assessed => { quote.held ??= reason; return done; };
    if (this.store.problem) held(this.store.problem);
    if (this.live(sessionId)) held('A review in this session is already under way.');
    try {
      if (on) {
        const { role, runs } = await this.role(meta, on, root);
        Object.assign(done, { role, runs });
        Object.assign(quote, { harness: role.harness, ...askedOf(role), sendsTo: role.goesTo.name });
        if (role.held) held(role.held);
        else if (this.limits.blocksModel(role.harness, role.model)) held(LIMITED);
      }
      const subject = checkout ? await this.inGit(root, quote, what) : await this.inFolder(root, quote, what);
      if (!what || !subject) return held('Choose what to review.');
      done.subject = subject;
      if (what.kind !== 'commit' && !this.ctx.settled(meta)) return held('This session is still working. Review it once it is done.');
      if (!on || !done.role) return held('Choose what it runs on first. Nothing is sent anywhere before that.');
      if (!quote.held) quote.agreement = digest([sessionId, what, subject.head, subject.mergeBase, subject.target, subject.taken?.digests, quote.leftOut, on, goesWith(done.role), this.scopes.filter(({ own }) => own.sessionId === sessionId).length]);
      return done;
    } catch (error) {
      if (error instanceof ReviewHeld) return held(error.message);
      throw error;
    }
  }

  /** What there is to review in a checkout, and the one thing of it that was chosen. */
  private async inGit(root: string, quote: OwnQuote, what?: OwnWhat): Promise<Subject | undefined> {
    const [at, state, target, log] = await Promise.all([git(root, ['rev-parse', '--verify', 'HEAD^{commit}']), checkoutState(root), projectBase(root), git(root, ['log', '-z', `--max-count=${OWN_LIMITS.commits}`, '--format=%H %ct %s'])]);
    if (at.code !== 0) throw new ReviewHeld('There is no commit here yet.');
    if (!state.changed) throw new ReviewHeld('Git can’t tell whether everything is committed.');
    const head = at.stdout.trim();
    if (log.code === 0) quote.commits = log.stdout.split('\0').flatMap((line) => { const [, sha, time, title] = /^(\w+) (\d+) ?([\s\S]*)$/.exec(line.trim()) ?? []; return sha ? [{ sha, title: title ?? '', at: Number(time) * 1000 }] : []; });
    const open = await sort(root, state.changed.sort(byCodeUnit));
    quote.files = open.files.slice(0, OWN_LIMITS.files);
    if (open.files.length > OWN_LIMITS.files) quote.moreFiles = open.files.length - OWN_LIMITS.files;
    const ignored = state.ignored.map((name) => ({ path: name, why: 'is ignored' }));
    const fork = target && target.name !== 'HEAD' ? await git(root, ['merge-base', target.sha, head]) : undefined;
    const from = fork?.code === 0 ? fork.stdout.trim() : undefined;
    if (target && from && from !== head) quote.change = { target: target.name, commits: Number((await git(root, ['rev-list', '--count', `${from}..${head}`])).stdout.trim()) || 1 };
    if (!what) return undefined;
    if (what.kind === 'files') {
      const { taken, leftOut } = await this.chosen(root, quote, what.files);
      // The rest of the last commit goes along, but not what may be secret in it.
      const known = new Set(open.leftOut.map((file) => file.path));
      const kept = [...(await tree(root, head)).keys()].filter((name) => maySecret(name) && !known.has(name)).map((name) => ({ path: name, why: 'may hold a password or key' }));
      quote.leftOut = this.shorten([...open.leftOut, ...kept, ...leftOut, ...ignored]);
      return { title: this.named(taken), head: digest(taken.digests), mergeBase: head, target: { name: 'the last commit', sha: head }, taken };
    }
    quote.leftOut = this.shorten([...state.changed.map((name) => ({ path: name, why: 'is not committed' })), ...ignored]);
    if (what.kind === 'commit') {
      const found = await git(root, ['rev-parse', '--verify', '--quiet', `${what.sha}^{commit}`]);
      if (found.code !== 0 || found.stdout.trim() !== what.sha || !await isAncestor(root, what.sha, head)) throw new ReviewHeld('This commit is not in the branch.');
      const parent = await git(root, ['rev-parse', '--verify', '--quiet', `${what.sha}^1^{commit}`]);
      if (parent.code !== 0) throw new ReviewHeld('This is the first commit of the project, so there is nothing to compare it with.');
      const title = (await git(root, ['log', '-1', '--format=%s', what.sha])).stdout.trim();
      return { title: title || short(what.sha), head: what.sha, mergeBase: parent.stdout.trim(), target: { name: 'the commit before it', sha: parent.stdout.trim() } };
    }
    // From here on as for a job.
    if (state.midOperation) throw new ReviewHeld('A merge or rebase is half done in this folder.');
    if (state.changed.length) throw new ReviewHeld(`Commit these first, or they would be left out: ${some(state.changed)}. Or review the uncommitted files by themselves.`);
    if (!target || target.name === 'HEAD') throw new ReviewHeld('Git can’t find the branch this is to land on.');
    if (!from || from === head) throw new ReviewHeld('There is no commit to review yet.');
    return { title: `Everything since ${target.name}`, head, mergeBase: from, target: { name: target.name, sha: target.sha } };
  }

  private async inFolder(root: string, quote: OwnQuote, what?: OwnWhat): Promise<Subject | undefined> {
    const offered = await plainFiles(root, path.join(this.snapshots, newId('list')));
    quote.files = offered.files;
    quote.leftOut = this.shorten(offered.leftOut);
    if (offered.more) quote.moreFiles = offered.more;
    if (!what) return undefined;
    if (what.kind !== 'files') throw new ReviewHeld('This is a plain folder without Git, so there is no commit to review. Choose files.');
    const { taken, leftOut } = await this.chosen(root, quote, what.files);
    quote.leftOut = this.shorten([...offered.leftOut, ...leftOut]);
    return { title: this.named(taken), head: digest(taken.digests), mergeBase: 'none', target: { name: '', sha: 'none' }, taken };
  }

  /** Only what was offered can be chosen, so nothing left out comes back in under its name. */
  private async chosen(root: string, { files: offered }: OwnQuote, files: readonly string[]): Promise<{ taken: Taken; leftOut: LeftOut[] }> {
    if (!files.length) throw new ReviewHeld('Choose at least one file.');
    const foreign = files.filter((name) => !offered.includes(name));
    if (foreign.length) throw new ReviewHeld(`These can’t be reviewed here any more: ${some(foreign)}.`);
    const taken = await take(root, files);
    const wanted = new Set(files);
    return { taken, leftOut: [...taken.leftOut, ...offered.filter((name) => !wanted.has(name)).map((name) => ({ path: name, why: 'was not chosen' }))] };
  }

  private named({ digests }: Taken): string { const [only] = digests; return digests.length === 1 && only ? only.path : `${digests.length} files`; }
  private shorten(all: LeftOut[]): LeftOut[] { return all.length > MOST_LEFT_OUT ? [...all.slice(0, MOST_LEFT_OUT), { path: `${all.length - MOST_LEFT_OUT} more`, why: 'also left out' }] : all; }

  // ---- one review -----------------------------------------------------------------------------

  /** The user wants exactly what they were shown reviewed. The same click twice is one review. */
  request({ sessionId, what, on, agreement, task, criteria }: OwnRequest): Promise<string> {
    return this.lanes.run(sessionId, async () => {
      if (this.live(sessionId)?.own.agreement === agreement) return 'This review is already under way';
      const { quote, root, subject, role, runs } = await this.assess(sessionId, what, on);
      if (quote.held) throw new Error(quote.held);
      if (!subject || !role || quote.agreement !== agreement) throw new Error('What this would start has changed since you saw it. Look at it again before you start it.');
      const meta = this.session(sessionId);
      const wanted = criteriaOf(criteria.join('\n'));
      const id = newId('scope');
      const snapshot = subject.taken ? path.join(this.snapshots, id) : undefined;
      try {
        // Files become commits now, so later edits are no part of it.
        const made = snapshot && subject.taken ? await commitTaken(snapshot, subject.taken, quote.plain ? undefined : { root, head: subject.mergeBase }) : { base: subject.mergeBase, head: subject.head };
        const source = { repo: snapshot ?? root, ...made, tip: subject.taken ? made.base : subject.target.sha };
        const { changed, patchId, rulesDigest } = await describeChange(source.repo, source.base, source.head, source.tip);
        if (!changed.length) throw new ReviewHeld('There is no change to review.');
        const at = this.ctx.now();
        const brief = this.brief(subject, quote, task.trim(), wanted);
        await this.update((draft) => {
          draft.scopes.push({
            v: 1, id, botId: OWN_REVIEWS, jobId: id, jobTitle: subject.title, projectRoot: meta.config.projectRoot, target: subject.target.name, builderSessionId: sessionId, generation: 1, repair: false, sendsTo: role.goesTo.name, route: digest(role.goesTo.route),
            briefs: [{ revision: 1, text: brief, at, criteria: wanted }], createdAt: at, updatedAt: at,
            own: { sessionId, root, kind: what.kind, plain: quote.plain, title: subject.title, ...(subject.taken ? { files: subject.taken.digests } : {}), leftOut: quote.leftOut, runs, agreement }
          });
          const candidateId = newId('cand');
          draft.candidates.push({ v: 1, id: candidateId, scopeId: id, head: subject.head, target: subject.target, mergeBase: subject.mergeBase, patchId, brief: 1, rulesDigest, by: 'you', at, ...(wanted.length ? {} : { notRun: [{ axis: 'spec' as const, why: 'No criteria were given to check it against.' }] }) });
          for (const axis of REVIEW_AXES) if (axis === 'standards' || wanted.length) {
            const attemptId = newId('rev');
            draft.attempts.push({ v: 1, id: attemptId, scopeId: id, candidateId, axis, round: 1, why: 'first', generation: 1, status: 'queued', createdAt: at });
            draft.operations.push({ v: 1, id: newId('op'), scopeId: id, attemptId, action: 'start-review', generation: 1, head: subject.head, state: 'intent', at });
          }
        });
        const waits = !!this.run || this.jobs.isRunning;
        void this.work(id, { on, agreed: goesWith(role), source, brief, criteria: wanted.length }).catch(this.warn(id)).finally(() => { if (snapshot) void rmrf(snapshot).catch(this.warn(`${id} files`)); });
        return waits ? 'It starts once the other review is done' : 'Review started';
      } catch (error) {
        if (snapshot) await rmrf(snapshot).catch(this.warn(`${id} files`));
        throw error;
      }
    });
  }

  private brief({ title, taken }: Subject, { plain, leftOut }: OwnQuote, task: string, criteria: readonly string[]): string {
    return [
      `# ${title}`,
      taken ? plain ? 'These are files of a plain folder as they are now. There is no earlier version of them, so the whole of each counts as new, and other files of the folder are not here.' : 'These are uncommitted files as they are now, on top of the last commit.' : 'This is committed work.',
      task ? `What it is for, in the user’s words:\n\n${task}` : 'The user did not say what it is for.',
      ...(leftOut.length ? [`Not included:\n${leftOut.map(({ path: name, why }) => `- ${name} ${why}`).join('\n')}`] : []),
      ...(criteria.length ? [`# Acceptance criteria\n\nSet by the user.\n\n${criteria.map((text, at) => `- ${criterionId(at)}: ${text}`).join('\n')}`] : [])
    ].join('\n\n');
  }

  private async work(scopeId: string, how: Parameters<OwnReviews['review']>[3]): Promise<void> {
    for (const { id } of this.attemptsOf(scopeId)) {
      const queued = () => !this.closed && !this.stopped.has(scopeId) && this.store.current.attempts.find((attempt) => attempt.id === id)?.status === 'queued';
      // One reviewer at a time on this computer, those of jobs included.
      while (queued() && (this.run || this.jobs.isRunning)) await new Promise((resolve) => setTimeout(resolve, this.ctx.waits.settleMs));
      const attempt = this.store.current.attempts.find((entry) => entry.id === id);
      const scope = this.scopes.find((entry) => entry.id === scopeId);
      if (!attempt || !scope || !queued()) continue;
      const run: OwnRun = this.run = { attemptId: id, scopeId, sign: this.ctx.now(), halt: new AbortController() };
      try { await this.review(run, scope, attempt, how); } finally {
        this.run = undefined;
        this.ctx.deps.changed();
        this.jobs.soon();
      }
    }
  }

  private async review(run: OwnRun, scope: OwnScope, attempt: ReviewAttempt, { on, agreed, source, brief, criteria }: { on: OwnRunner; agreed: string; source: { repo: string; base: string; head: string; tip: string }; brief: string; criteria: number }): Promise<void> {
    const { own } = scope;
    let copyId: string | undefined;
    let came: { ending: Ending; report?: Report | undefined; said: string } = { ending: { status: 'failed' }, said: '' };
    try {
      const meta = this.session(own.sessionId);
      const { role } = await this.role(meta, on, own.root);
      if (role.held) throw new ReviewHeld(role.held);
      if (this.limits.blocksModel(role.harness, role.model)) throw new ReviewHeld(LIMITED);
      if (goesWith(role) !== agreed) throw new ReviewHeld(`This would now run on other settings, and the code would go to ${role.goesTo.name}. You were shown ${scope.sendsTo ?? 'something else'}. Start it again if that is all right.`);
      const matters = own.kind === 'change' ? await movedBefore(source.repo, { head: source.head, mergeBase: source.base }, source.tip) : [];
      const moved = matters ? matters.length ? matters : undefined : [];
      if (run.cut || this.closed) return;
      const copy = await this.copies.make({ id: attempt.id, repo: source.repo, outside: [own.root, meta.cwd, scope.projectRoot], head: source.head, mergeBase: source.base, brief, target: { sha: source.tip, ...(moved ? { moved } : {}) } });
      copyId = copy.id;
      if (run.cut || this.closed) return;
      came = await this.runner.read(run, {
        attempt, asked: reviewOf(attempt.axis, 1, attempt.axis === 'spec' ? criteria : 0), role, copy, ...(moved ? { also: TARGET_MOVED } : {}), title: `${own.title} · ${attempt.axis === 'spec' ? 'Spec ' : ''}review`, projectRoot: scope.projectRoot,
        tag: { botId: OWN_REVIEWS, role: 'review', jobId: scope.id, attemptId: attempt.id }, from: { name: 'You', title: own.title },
        edit: (change) => this.update((draft) => { for (const entry of draft.attempts) if (entry.id === attempt.id) change(entry); })
      });
    } catch (error) {
      came = { ending: { status: 'failed', error: errorMessage(error) }, said: '' };
    } finally {
      // The next start finds it as it is.
      if (!this.closed) {
        await this.runner.putAway(run, copyId);
        await this.settle(run, scope, came);
      }
    }
  }

  private async settle(run: OwnRun, scope: OwnScope, { ending, report, said }: { ending: Ending; report?: Report | undefined; said: string }): Promise<void> {
    const { sessions } = this.ctx.deps;
    const meta = run.sessionId ? sessions.get(run.sessionId) : undefined;
    // It counts for the whole account, so for the next reviewer and for bots too.
    if (ending.status === 'failed' && ending.limit && meta) await this.limits.hit(meta, ending.limit, () => undefined).catch(this.warn('limit'));
    const model = run.sessionId ? assistantModel(await sessions.transcript(run.sessionId)) : undefined;
    // Only a session's own change was surely written there.
    const builderModel = scope.own.kind === 'change' && sessions.get(scope.own.sessionId) ? assistantModel(await sessions.transcript(scope.own.sessionId)) : undefined;
    const kept = said ? await this.store.keep(redactSecrets(said)) : undefined;
    await this.compare(scope);
    await this.update((draft) => {
      saveResult(draft, run, { ending, report: ending.status === 'completed' ? report : undefined, model, builderModel, kept, at: this.ctx.now(), findingId: () => newId('find') });
      for (const entry of draft.scopes) if (entry.id === scope.id) entry.updatedAt = this.ctx.now();
    });
  }

  // ---- what the session manager asks ----------------------------------------------------------

  /** What bounds this session while its review runs. Nothing else ever starts one. */
  context(meta: SessionMeta): ReviewContext | undefined {
    const { run } = this;
    return run && meta.bot?.role === 'review' && meta.bot.botId === OWN_REVIEWS && meta.bot.attemptId === run.attemptId && (!run.sessionId || run.sessionId === meta.id) ? run.context : undefined;
  }

  onEvent({ id }: SessionMeta, event: SessionEvent): void { if (this.run?.sessionId === id) hear(this.run, event, this.ctx.now()); }

  /** Someone stopped the reviewer's own session. That stops all of this review. */
  halted(sessionId: string): void { if (this.run?.sessionId === sessionId && !this.run.over) void this.stop(this.run.scopeId).catch(this.warn('stop')); }

  /** Counts at once for all of it. */
  async stop(id: string): Promise<string> {
    this.stopped.add(id);
    if (this.run?.scopeId === id) cutRun(this.run, { status: 'stopped', detail: STOPPED });
    if (!this.attemptsOf(id).some(isLiveReview)) return 'There is no review to stop';
    await this.update((draft) => {
      const at = this.ctx.now();
      // Also the one that runs: the app can close before that one is settled, and it was stopped all the same.
      for (const attempt of draft.attempts) if (attempt.scopeId === id && isLiveReview(attempt)) Object.assign(attempt, { status: 'stopped', detail: STOPPED, endedAt: at });
      for (const operation of draft.operations) if (operation.scopeId === id && operation.state === 'intent') Object.assign(operation, { state: 'held', detail: STOPPED, settledAt: at });
    });
    return 'Review stopped';
  }

  /** All of them, each at once. */
  async stopAll(): Promise<void> {
    await Promise.all(this.scopes.filter(({ id }) => this.attemptsOf(id).some(isLiveReview)).map(({ id }) => this.stop(id)));
  }

  async hide(id: string): Promise<void> { await this.update((draft) => { for (const { id: scopeId, own } of draft.scopes) if (scopeId === id && own) own.hidden = true; }); }
}
