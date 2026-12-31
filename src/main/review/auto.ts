/**
 * Which jobs are reviewed without a click. Kept beside the reviews and not with the bots: an older app version refuses
 * a bot with a field it doesn't know, and leaves this file alone. Only the user's own window ever changes a switch.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { botProjects, type Bot, type BotJob } from '../../shared/bots';
import { AUTO_MODES, AUTO_SCOPES, autoRank, type AutoChange, type AutoMode, type AutoQuote, type AutoScope, type AutoShown, type AutoSwitch, type AutoView, type JobAuto } from '../../shared/review-auto';
import { canReview, criteriaIn, criteriaOf } from '../../shared/review';
import { harnessShort } from '../../shared/session-title';
import type { HarnessId } from '../../shared/types';
import type { BotContext } from '../bots/context';
import { pathKey, samePath } from '../util/paths';
import type { RoleSession } from './roles';
import type { ReviewStore } from './store';

/** What the choice of a reviewer's session looks at. */
export type RoleJob = Pick<BotJob, 'jobHarness' | 'effort' | 'projectRoot' | 'builderSessionId'>;
type Role = RoleSession & { held?: string; goesTo: { name: string; route: string } };
/** What holds for a job. `shown`: what the user agreed to, if it is on. */
export interface AutoNow extends Pick<JobAuto, 'mode' | 'from' | 'why'> { shown: readonly AutoShown[]; /** They agreed to one investigation per job with it. */ investigates?: boolean; criteria?: { list: string[]; at: number } }

export const routeDigest = (route: string): string => createHash('sha256').update(route).digest('hex');
const text = z.string().min(1);
// A value or field this version doesn't know never counts as a yes: the field may be what restricts it.
const saved = z.strictObject({
  v: z.literal(1), scope: z.enum(AUTO_SCOPES), key: text, mode: z.enum(AUTO_MODES).catch('off'),
  shown: z.array(z.strictObject({ harness: text, sendsTo: z.string(), route: text, model: z.strictObject({ provider: text, model: text }).optional().catch(undefined) })).optional().catch(undefined),
  criteria: z.array(z.string()).optional().catch(undefined), narrows: z.boolean().optional().catch(true), why: z.string().optional().catch(undefined), at: z.number().catch(0)
});
const agreed = z.object({ scope: z.enum(AUTO_SCOPES), key: text, at: z.number() });
type Agreed = z.infer<typeof agreed>;
const UNREADABLE = 'The switches for automatic reviews were saved in a way this version can’t read, so nothing starts by itself. They have not been changed.';
const agreements = (saved: unknown): Agreed[] => Array.isArray(saved) ? saved.flatMap((raw: unknown) => agreed.safeParse(raw).data ?? []) : [];
const CHANGED = 'What this would switch on has changed since you saw it. Look at it again.';
const lower = (one: AutoMode, other: AutoMode): AutoMode => autoRank(one) < autoRank(other) ? one : other;

export class AutoReviews {
  /** What the user has just taken away, before it is saved, and for as long as it can't be. */
  private readonly taken = new Map<string, { scope: AutoScope; key: string; mode: AutoMode; why?: string | undefined }>();
  /** How often each switch was touched, so an earlier yes never outlives a later no. */
  private readonly touched = new Map<string, number>();
  private read?: { raw: unknown; switches: AutoSwitch[]; problem?: string };

  constructor(private readonly ctx: BotContext, private readonly store: ReviewStore, private readonly role: (job: RoleJob, bot: Bot) => Promise<Role>, private readonly builder: (job: BotJob) => Promise<Role | undefined>) {}

  private switches(): { switches: AutoSwitch[]; problem?: string } {
    if (this.store.problem) return { switches: [], problem: this.store.problem };
    const { auto: raw } = this.store.current;
    if (this.read?.raw === raw && this.read) return this.read;
    const parsed = raw === undefined ? [] : Array.isArray(raw) ? raw.map((entry) => saved.safeParse(entry)) : undefined;
    // One that can't be read may be the one that says no.
    const problem = !parsed || parsed.some(({ success }) => !success) ? UNREADABLE : undefined;
    this.read = { raw, switches: problem ? [] : (parsed ?? []).flatMap(({ data }) => data ? [data as AutoSwitch] : []), ...(problem ? { problem } : {}) };
    return this.read;
  }

  /** Bound to the moment the switch was set, so one that an older version set again since doesn't count. */
  private agreed(own: Pick<AutoSwitch, 'scope' | 'key' | 'at'> | undefined, saved: unknown = this.store.current.autoInvestigates): boolean {
    return !!own && agreements(saved).some(({ scope, key, at }) => scope === own.scope && at === own.at && this.same(scope, key, own.key));
  }

  private same(scope: AutoScope, one: string, other: string): boolean { return scope === 'project' ? samePath(one, other) : one === other; }

  private saved(scope: AutoScope, key: string): AutoSwitch | undefined { return this.switches().switches.find((entry) => entry.scope === scope && this.same(scope, entry.key, key)); }

  private find(scope: AutoScope, key: string): Pick<AutoSwitch, 'mode' | 'shown' | 'criteria' | 'narrows' | 'why' | 'at'> | undefined {
    const own = this.saved(scope, key);
    const less = [...this.taken.values()].find((entry) => entry.scope === scope && this.same(scope, entry.key, key));
    if (!less) return own;
    return { at: 0, narrows: true, ...own, mode: own ? lower(own.mode, less.mode) : less.mode, ...(less.why ? { why: less.why } : {}) };
  }

  /** The project's switch, narrowed by its bot's, narrowed by the job's. Only a job's own yes goes past the other two. */
  of(job: BotJob): AutoNow {
    const { problem } = this.switches();
    const off = (from: JobAuto['from'], why: string): AutoNow => ({ mode: 'off', from, why, shown: [] });
    if (problem) return off('none', problem);
    const own = this.find('job', job.id);
    if (own?.mode === 'off') return off('job', own.why ?? 'You switched them off for this job.');
    const criteria = own?.criteria ? { criteria: { list: own.criteria, at: own.at } } : {};
    if (own && !own.narrows) return { mode: own.mode, from: 'job', shown: own.shown ?? [], ...(this.agreed(this.saved('job', job.id)) ? { investigates: true } : {}), ...criteria, ...(own.mode === 'review' ? { why: 'Repair is not switched on for this job.' } : {}) };
    const project = this.find('project', job.projectRoot);
    if (!project) return off('none', 'They are not switched on for this project.');
    if (project.mode === 'off') return off('project', 'You switched them off for this project.');
    const bot = this.find('bot', job.botId);
    const name = this.ctx.state.bots.find(({ id }) => id === job.botId)?.name ?? 'its bot';
    if (bot?.mode === 'off') return off('bot', `You switched them off for ${name}.`);
    const mode = lower(project.mode, lower(bot?.mode ?? 'repair', own?.mode ?? 'repair'));
    const from = project.mode === 'review' ? 'project' : bot?.mode === 'review' ? 'bot' : own?.mode === 'review' ? 'job' : 'project';
    return { mode, from, shown: project.shown ?? [], ...(this.agreed(this.saved('project', job.projectRoot)) ? { investigates: true } : {}), ...criteria, ...(mode === 'review' ? { why: `Repair is ${from === 'project' ? 'not switched on for this project' : `switched off for ${from === 'bot' ? name : 'this job'}`}.` } : {}) };
  }

  /** Why this is not what the user agreed to. A model may change, and is shown. */
  unlike(job: BotJob, now: { harness: HarnessId; sendsTo: string; route: string }, repair = false): string | undefined {
    const { shown } = this.of(job);
    if (shown.some(({ harness, sendsTo, route }) => harness === now.harness && sendsTo === now.sendsTo && route === now.route)) return undefined;
    return `Automatic ${repair ? 'repair waits for you: the builder runs' : 'reviews wait for you: this one would run'} on ${harnessShort(now.harness)} and ${repair ? 'sends' : 'send'} the code to ${now.sendsTo || 'an unknown address'}${shown.some(({ sendsTo }) => sendsTo === now.sendsTo) ? ' in another way than you agreed to' : ', which you have not agreed to'}. ${repair ? 'Send the findings yourself' : 'Switch them on again'} if that is all right.`;
  }

  /** What switching it on would mean. Changes and starts nothing. */
  async quote(scope: 'project' | 'job', key: string): Promise<AutoQuote> { return (await this.assess(scope, key)).quote; }

  private async assess(scope: 'project' | 'job', key: string): Promise<{ quote: AutoQuote; shown: AutoShown[] }> {
    const { bots, folders } = { bots: this.ctx.state.bots, folders: this.ctx.deps.settings().folders };
    const job = scope === 'job' ? this.ctx.job(key) : undefined;
    const root = job ? job.projectRoot : folders.find((folder) => samePath(folder, key));
    if (!root) throw new Error('That folder is not one of your projects.');
    const asked = job ? [{ bot: this.ctx.bot(job.botId), job: job as RoleJob }] : bots.filter((bot) => !bot.archived && this.find('bot', bot.id)?.mode !== 'off' && botProjects(bot, folders).some((folder) => samePath(folder, root)))
      .map((bot) => ({ bot, job: { projectRoot: root, ...(bot.jobHarness ? { jobHarness: bot.jobHarness } : {}) } }));
    const roles = await Promise.all(asked.map(async ({ bot, job: of }) => ({ name: bot.name, role: await this.role(of, bot) })));
    // A builder that began before its bot was changed goes another way than its reviewers, and gets the repair.
    const builder = job && await this.builder(job);
    const reviewer = roles[0]?.role;
    if (builder && reviewer && (builder.harness !== reviewer.harness || builder.goesTo.route !== reviewer.goesTo.route)) roles.push({ name: 'The builder, for a repair', role: builder });
    const runs: AutoQuote['runs'] = [];
    const shown: AutoShown[] = [];
    for (const { name, role: { harness, model, effort, goesTo, held } } of roles) {
      const run = { harness, ...(model ? { model } : {}), ...(effort ? { effort } : {}), sendsTo: goesTo.name, ...(held ? { held } : {}) };
      const known = runs.find(({ bots: _bots, ...other }) => JSON.stringify(other) === JSON.stringify(run));
      if (known) known.bots.push(name); else runs.push({ bots: [name], ...run });
      if (!held && canReview(harness)) shown.push({ harness, sendsTo: goesTo.name, route: routeDigest(goesTo.route), ...(model ? { model } : {}) });
    }
    const own = job && this.find('job', job.id);
    const delivery = job && this.store.current.scopes.find(({ jobId }) => jobId === job.id);
    const known = job && (delivery?.briefs.at(-1)?.criteria ?? own?.criteria);
    const suggested = job && !known ? criteriaIn(job.brief) : [];
    const { problem } = this.switches();
    const held = problem ?? (job?.ended ? 'This job has ended.' : job?.plain ? 'This project is a plain folder without Git, so there is no commit to review.' : undefined)
      ?? (!runs.length ? 'No bot works in this project yet.' : !shown.length ? runs[0]?.held : undefined);
    return { shown, quote: {
      scope, key: job ? job.id : root, ...(held ? { held } : {}), runs, agreement: routeDigest(JSON.stringify([scope, key, runs, shown])),
      ...(job ? { used: [...this.store.current.attempts, ...this.store.current.investigations ?? []].filter(({ scopeId, sessionId }) => scopeId === delivery?.id && sessionId).length, criteria: known ?? suggested, ...(suggested.length ? { suggested: true } : {}) } : {})
    } };
  }

  /** What it takes away counts before this returns for the first time. What it adds counts once it is saved. */
  async change({ scope, key, mode, agreement, criteria, investigates }: AutoChange, why?: string): Promise<void> {
    const id = `${scope}:${scope === 'project' ? pathKey(key) : key}`;
    const turn = (this.touched.get(id) ?? 0) + 1;
    this.touched.set(id, turn);
    const job = scope === 'job' ? this.ctx.job(key) : undefined;
    const has = job ? this.of(job).mode : this.find(scope, key)?.mode ?? (scope === 'bot' ? 'repair' : 'off');
    const less = mode === 'off' || autoRank(mode) < autoRank(has);
    const before = this.taken.get(id);
    const taken = less ? { scope, key, mode, why } : before;
    if (less && taken) this.taken.set(id, taken);
    let shown: AutoShown[] | undefined;
    if (!less && scope !== 'bot') {
      const now = await this.assess(scope, key);
      if (now.quote.held) throw new Error(now.quote.held);
      if (!agreement || now.quote.agreement !== agreement) throw new Error(CHANGED);
      ({ shown } = now);
    }
    const { problem } = this.switches();
    if (problem) throw new Error(problem);
    await this.store.update((draft) => {
      // A no is always saved: it was asked to be before any later yes.
      if (!less && this.touched.get(id) !== turn) throw new Error('You changed this again before it was saved.');
      const list = (draft.auto ??= []) as AutoSwitch[];
      const own = list.find((entry) => entry.scope === scope && this.same(scope, entry.key, key));
      const next: AutoSwitch = { v: 1, scope, key, mode, at: this.ctx.now() };
      if (less) {
        if (own?.shown) next.shown = own.shown;
        if (own?.criteria) next.criteria = own.criteria;
        if (scope === 'job' && (!own || own.narrows)) next.narrows = true;
        if (why) next.why = why;
      } else {
        if (shown) next.shown = shown;
        if (scope === 'job' && criteria) next.criteria = criteriaOf(criteria.join('\n'));
      }
      // Taking something away leaves the rest of what was agreed to as it was.
      const covers = less ? this.agreed(own, draft.autoInvestigates) : investigates === true && scope !== 'bot';
      const others = agreements(draft.autoInvestigates).filter((entry) => entry.scope !== scope || !this.same(scope, entry.key, key));
      if (covers) draft.autoInvestigates = [...others, { scope, key, at: next.at }]; else if (draft.autoInvestigates !== undefined) draft.autoInvestigates = others;
      draft.auto = [...list.filter((entry) => entry !== own), ...(scope === 'bot' && mode === 'repair' ? [] : [next])];
    });
    if (this.taken.get(id) === taken) this.taken.delete(id);
  }

  /** Of a project, bots or jobs that are gone: one that comes back begins without a switch. */
  async forget(gone: (entry: Pick<AutoSwitch, 'scope' | 'key'>) => boolean): Promise<void> {
    for (const [id, entry] of this.taken) if (gone(entry)) this.taken.delete(id);
    if (!this.switches().switches.some(gone)) return;
    await this.store.update((draft) => { 
      draft.auto = (draft.auto as AutoSwitch[]).filter((entry) => !gone(entry));
      if (draft.autoInvestigates !== undefined) draft.autoInvestigates = agreements(draft.autoInvestigates).filter((entry) => !gone(entry));
    });
  }

  /** Undefined as long as nothing was ever switched. */
  view(extra: (job: BotJob, now: AutoNow) => Pick<JobAuto, 'note' | 'waiting'>): AutoView | undefined {
    const { switches, problem } = this.switches();
    if (!switches.length && !this.taken.size && !(problem && problem !== this.store.problem)) return undefined;
    const keys = (scope: AutoScope) => [...new Set([...switches, ...this.taken.values()].flatMap((entry) => entry.scope === scope ? [entry.key] : []))];
    return {
      ...(problem ? { problem } : {}),
      projects: keys('project').map((root) => { const own = this.find('project', root); return { root, mode: own?.mode ?? 'off', sendsTo: [...new Set((own?.shown ?? []).map(({ sendsTo }) => sendsTo))] }; }),
      bots: keys('bot').map((id) => ({ id, mode: this.find('bot', id)?.mode ?? 'off' })),
      jobs: this.ctx.state.jobs.filter((job) => !job.ended && !job.plain).map((job) => {
        const now = this.of(job);
        return { jobId: job.id, mode: now.mode, from: now.from, ...(now.why ? { why: now.why } : {}), ...extra(job, now) };
      })
    };
  }
}
