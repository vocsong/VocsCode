/** What a bot's own tools do. Every call is checked against the bot, its projects and whose turn it is. */
import path from 'node:path';
import { z } from 'zod';
import { BOT_LIMITS, botEffort, botProjects, isOpenJob, mergesItself, type Bot, type BotJob, userTurnsOnly } from '../../shared/bots';
import { EFFORT_LEVELS } from '../../shared/harness-meta';
import { ROUTINE_ID } from '../../shared/routines';
import type { EffortLevel } from '../../shared/types';
import { git, gitFolderBranch } from '../git/exec';
import { errorMessage } from '../util/async';
import { onDisk } from '../util/disk-fs';
import { samePath } from '../util/paths';
import { newId, type BotContext } from './context';
import { commentText, type Said } from './job-pr';
import type { BotJobs } from './jobs';
import { mentionsMerge, normal, refusesMerge } from './merge-words';
import type { BotDecisions } from './decisions';
import { shorten } from './prompts';
import type { BotWakes, TurnOrigin } from './wakes';
import { checkoutState } from './worktrees';

const effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly EffortLevel[]).optional();
const delivery = z.enum(['steer', 'queue']).optional();
const line = (max: number) => z.string().trim().min(1).max(max);
const jobId = z.string().regex(/^job_[a-f0-9]{6}$/, 'Use a job id such as job_ab12cd.');
const routedJob = z.union([jobId, z.string().regex(/^compute_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)]);
const branch = z.string().regex(/^[\w][\w./-]*$/, 'That is not a branch name.').optional();

const schemas = {
  start_job: z.strictObject({ project: line(500), title: line(BOT_LIMITS.title), brief: line(BOT_LIMITS.brief), effort, after: jobId.optional(), base: branch }),
  add_session: z.strictObject({ job: jobId, brief: line(BOT_LIMITS.brief), effort }),
  list_jobs: z.strictObject({}),
  read_job: z.strictObject({ job: routedJob }),
  message_job: z.strictObject({ job: routedJob, text: line(BOT_LIMITS.brief).optional(), effort, mode: delivery, hold: line(BOT_LIMITS.hold).optional() })
    .refine((input) => !input.text !== !input.hold, 'Give either text, or hold to leave the job as it is.')
    .refine((input) => !input.hold || !input.effort && !input.mode, 'hold sends nothing, so it takes no effort or mode.'),
  stop_job: z.strictObject({ job: routedJob }),
  request_merge: z.strictObject({ job: jobId, summary: line(1000), ask: z.boolean().optional() }),
  finish_job: z.strictObject({ job: jobId, outcome: z.enum(['done', 'dropped']), summary: line(1000), keep: z.boolean().optional() }).refine((input) => !input.keep || input.outcome === 'done', 'keep goes with done: a dropped job is removed.'),
  project_status: z.strictObject({ project: line(500) }),
  remember: z.strictObject({ text: line(BOT_LIMITS.memory) }),
  forget: z.strictObject({ memory: z.string() }),
  follow_up: z.strictObject({ in: z.string().regex(/^[1-9]\d{0,3}(m|h)$/), note: line(1000) }),
  list_routines: z.strictObject({}),
  delete_routine: z.strictObject({ id: z.string().length(18).regex(ROUTINE_ID) }),
  schedule: z.strictObject({ name: line(60), every: z.string().optional(), at: z.string().optional(), task: line(4000) })
    .refine((input) => !!input.every !== !!input.at, 'Give exactly one of every and at.'),
  suggest: z.strictObject({ project: line(500), title: line(BOT_LIMITS.title), reason: line(1000), brief: line(BOT_LIMITS.brief) }),
  ask_decision: z.strictObject({
    question: line(BOT_LIMITS.question), why: line(BOT_LIMITS.why), recommended: z.number().int().min(1).max(4), many: z.boolean().optional(), job: jobId.optional(),
    options: z.array(z.strictObject({ label: line(BOT_LIMITS.option), does: line(BOT_LIMITS.does), start_job: z.strictObject({ project: line(500), title: line(BOT_LIMITS.title) }).optional(), effort, continue_job: z.boolean().optional() })).min(2).max(4)
  }).refine((input) => input.recommended <= input.options.length, 'recommended is the number of one of the options.')
    .refine((input) => new Set(input.options.map(({ label }) => normal(label))).size === input.options.length, 'Give each option a label of its own.')
    .refine((input) => !!input.job || input.options.every((option) => !option.effort || option.start_job), 'An effort needs the job it is for: name it in job, or start one with the option.')
    .refine((input) => input.options.every((option) => !option.continue_job || input.job && !option.start_job), 'continue_job is about the job named in job, and does not go with start_job.'),
  withdraw_decision: z.strictObject({ decision: z.string().regex(/^dec_[a-f0-9]{6}$/, 'Use an id such as dec_ab12cd.') }),
  nothing_to_report: z.strictObject({})
};
/** The one tool of a job's own session: it names a commit and nothing else. */
const submitSchema = z.strictObject({ tool: z.literal('submit_candidate'), args: z.strictObject({ commit: z.string().regex(/^[0-9a-fA-F]{7,64}$/, 'Give the commit’s id, as git rev-parse HEAD prints it.') }) });
type ToolName = keyof typeof schemas;
type Args<K extends ToolName> = z.output<(typeof schemas)[K]>;

const READS: readonly ToolName[] = ['list_jobs', 'read_job', 'project_status', 'list_routines'];

/** Why this turn may not make this call, or nothing. The model's own account of its authority is never used. */
export function refusal(tool: ToolName, origin: TurnOrigin): string | undefined {
  if (READS.includes(tool) || tool === 'nothing_to_report') return;
  if (origin === 'checkin') return ['suggest', 'ask_decision', 'withdraw_decision'].includes(tool) ? undefined : 'A check-in can only read, suggest one thing, ask with ask_decision, or report nothing.';
  if (tool === 'start_job' && origin === 'update') return 'Only the user starts work. Offer it with suggest, or with ask_decision and start_job in the option.';
  if (tool === 'delete_routine' && origin !== 'user') return 'Only the user can ask to delete repeating work, in a message of their own.';
  if (tool === 'schedule' && origin !== 'user') return 'Only the user sets up repeating work, in a message of their own. Bring it up when they next write.';
  return undefined;
}

export class BotTools {
  constructor(
    private readonly ctx: BotContext, private readonly jobs: BotJobs, private readonly wakes: BotWakes, private readonly decisions: BotDecisions,
    /** What the user changed about a bot since its harness was told who it is. Asking passes it on. */
    private readonly changed: (botId: string) => string | undefined,
    private readonly handOver: (sessionId: string, commit: string) => Promise<string>
  ) {}

  /** From a job's session. It gets none of the bot's tools. */
  async submit(sessionId: string, raw: unknown): Promise<{ ok: boolean; text: string }> {
    const parsed = submitSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, text: `Not done: ${parsed.error.issues.map(({ path: at, message }) => `${at.join('.') || 'arguments'}: ${message}`).join('; ')}` };
    try { return { ok: true, text: await this.handOver(sessionId, parsed.data.args.commit) }; } catch (error) { return { ok: false, text: errorMessage(error) }; }
  }

  async call(botId: string, raw: unknown): Promise<{ ok: boolean; text: string }> {
    try {
      const { tool, args } = z.object({ tool: z.string(), args: z.unknown() }).parse(raw);
      if (!Object.hasOwn(schemas, tool)) return { ok: false, text: 'There is no such tool.' };
      const name = tool as ToolName;
      const parsed = schemas[name].safeParse(args);
      if (!parsed.success) return { ok: false, text: `Not done: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ')}` };
      const no = refusal(name, this.wakes.origin(botId));
      if (no) return { ok: false, text: no };
      const stop = this.ctx.automation.view();
      if (stop && !READS.includes(name) && name !== 'nothing_to_report' && this.wakes.isOutdated(botId, stop.at)) return { ok: false, text: 'Not done: the user has stopped all automation. You can read, and do what they ask in a message of their own. Only they can allow the rest again, in Settings.' };
      const changed = READS.includes(name) ? undefined : this.changed(botId);
      if (changed) return { ok: false, text: `Not done yet, because the user has just changed how you work. This is what holds now:\n\n${changed}\n\nIf this call still makes sense, make it again.` };
      const bot = this.ctx.bot(botId);
      if (bot.archived) return { ok: false, text: 'This bot is archived.' };
      return { ok: true, text: await this.run(name, bot, parsed.data) };
    } catch (error) {
      return { ok: false, text: errorMessage(error) };
    }
  }

  private run(name: ToolName, bot: Bot, args: unknown): Promise<string> {
    return (this.actions[name] as (bot: Bot, args: unknown) => Promise<string>)(bot, args);
  }

  private project(bot: Bot, wanted: string): string {
    const projects = botProjects(bot, this.ctx.deps.settings().folders);
    const byName = projects.filter((root) => path.basename(root).toLowerCase() === wanted.trim().toLowerCase());
    const found = projects.find((root) => path.isAbsolute(wanted) && samePath(root, wanted)) ?? (byName.length === 1 ? byName[0] : undefined);
    if (!found) throw new Error(byName.length > 1 ? `Several projects are called ${wanted}. Use the full path.` : `${wanted} is not one of your projects.`);
    return found;
  }

  private own(bot: Bot, id: string): BotJob {
    const job = this.ctx.job(id);
    if (job.botId !== bot.id) throw new Error('There is no such job.');
    return job;
  }

  /**
   * The level a call asks for, if this turn may ask for it. Whether the user really wanted more can't be told here,
   * only whether the turn answers them. With no level to compare with, any counts as more.
   */
  private level(bot: Bot, wanted: EffortLevel | undefined, job?: string, named?: EffortLevel): { effort?: EffortLevel } {
    if (!wanted) return named ? { effort: named } : {};
    if (wanted === named || this.decisions.allowsEffort(bot.id, wanted, job)) return { effort: wanted };
    // The card named a level for this job, and that is what they agreed to.
    if (named) throw new Error(`Not done: the user chose ${named} effort for this job. Use that, or leave effort out.`);
    const own = botEffort(bot, this.ctx.deps.settings().defaultEffort);
    if (!this.byUser(bot) && (!own || EFFORT_LEVELS.indexOf(wanted) > EFFORT_LEVELS.indexOf(own))) {
      throw new Error(`Not done: ${own ? `${wanted} is above your own effort, ${own}` : `you have no effort of your own to compare ${wanted} with`}, and nothing the user said in this turn names it. Leave effort out to go on without it. If the work needs more, ask with ask_decision and give the option that effort; choosing it is what allows it.`);
    }
    return { effort: wanted };
  }

  private readonly actions: { [K in ToolName]: (bot: Bot, args: Args<K>) => Promise<string> } = {
    start_job: async (bot, { project, title, brief, effort: wanted, after, base }) => {
      const root = this.project(bot, project);
      const origin = this.wakes.origin(bot.id);
      const item = this.wakes.answering(bot.id);
      const scheduled = origin === 'schedule';
      const answer = origin === 'answer' ? this.decisions.start(bot.id, root, title) : undefined;
      const level = this.level(bot, wanted, undefined, answer?.effort);
      const said = answer ? answer.said : (await this.said(bot))?.text ?? '';
      if (this.ctx.deps.compute) {
        const current = () => this.wakes.origin(bot.id) === origin && this.wakes.answering(bot.id) === item &&
          !this.ctx.bot(bot.id).archived && this.project(this.ctx.bot(bot.id), project) === root;
        if (!current() || origin === 'user' && !item) throw Error('The user turn changed. Ask again.');
        const remote = await this.ctx.deps.compute.start(bot, item, root, title, brief, this.ctx.deps.settings(), !!(after || base || level.effort), current);
        if (remote) return remote;
      }
      const asksFirst = refusesMerge(said);
      const job = await this.jobs.start(bot.id, { scheduled, projectRoot: root, title, brief, ...level, ...(after ? { after } : {}), ...(base ? { from: base } : {}), ...(asksFirst ? { asksFirst } : {}) }, answer?.take);
      if (bot.chatSessionId) this.ctx.deps.sessions.postCard(bot.chatSessionId, { text: `Job: ${title}`, botJob: job.id });
      const hint = !asksFirst && mentionsMerge(said) && !job.plain && !mergesItself(job, bot) ? ' If they want it merged without being asked again, tell them to press “Merge when ready” on its card.' : '';
      return `${job.id} is on its way. The user sees its card, and you’ll be told when it reports.${hint}`;
    },
    add_session: async (bot, { job, brief, effort: wanted }) => {
      const target = this.own(bot, job);
      if ((target.jobHarness ?? bot.harness) === 'antigravity' && !this.onTheirWord(bot, target)) throw new Error('Only the user can request another Antigravity session. Ask with ask_decision, with this job and continue_job in the option.');
      await this.jobs.addSession(target.id, brief, { ...this.level(bot, wanted, target.id), byUser: this.onTheirWord(bot, target) || this.wakes.origin(bot.id) === 'schedule' });
      return 'The session is working. You’ll be told when it reports.';
    },
    list_jobs: async (bot) => {
      const jobs = this.ctx.state.jobs.filter((job) => job.botId === bot.id);
      const shown = [...jobs.filter(isOpenJob), ...jobs.filter((job) => !isOpenJob(job)).slice(-5)];
      return [...shown.map(job => this.jobs.line(job, bot)), ...this.ctx.deps.compute?.lines(bot.id) ?? []].map(line => `- ${line}`).join('\n') || 'No jobs yet.';
    },
    read_job: async (bot, { job: id }) => id.startsWith('compute_') && this.ctx.deps.compute
      ? this.ctx.deps.compute.job(bot.id, id, 'read') : this.readJob(this.own(bot, id), bot),
    message_job: async (bot, { job, text, effort: wanted, mode, hold }) => {
      if (job.startsWith('compute_') && this.ctx.deps.compute) {
        if (hold || wanted || mode) throw Error('Send only text to the original paired job.');
        return this.ctx.deps.compute.job(bot.id, job, 'message', text);
      }
      const target = this.own(bot, job);
      if (hold) return this.jobs.putOnHold(target.id, hold);
      if (!text) throw new Error('Give the message in text.');
      if ((this.ctx.builderOf(target)?.config.harness ?? target.jobHarness ?? bot.harness) === 'antigravity' && !this.onTheirWord(bot, target)) throw new Error('Only the user can request an Antigravity follow-up. Ask with ask_decision, with this job and continue_job in the option.');
      return this.jobs.message(target.id, text, { ...this.level(bot, wanted, target.id), ...(mode ? { mode } : {}), byUser: this.onTheirWord(bot, target) || this.wakes.origin(bot.id) === 'schedule' });
    },
    stop_job: async (bot, { job: id }) => {
      if (id.startsWith('compute_') && this.ctx.deps.compute) return this.ctx.deps.compute.job(bot.id, id, 'stop');
      const job = this.own(bot, id);
      if (!job.ended && !job.sessionIds.length) throw new Error('It has not started yet. If it should not start at all, drop it with finish_job.');
      return await this.jobs.stop(id) ? 'Stopped. It won’t be merged without asking the user. Its work is still there.' : 'Stopped. Its work is still there.';
    },
    request_merge: async (bot, { job, summary, ask }) => this.jobs.requestMerge(this.own(bot, job).id, summary, this.said(bot), ask),
    finish_job: async (bot, { job, outcome, summary, keep }) => this.jobs.finish(this.own(bot, job).id, outcome, summary, this.byUser(bot), keep),
    project_status: async (bot, { project }) => {
      const root = this.project(bot, project);
      const { github } = this.ctx.deps;
      const [folder, prs, issues] = await Promise.all([gitFolderBranch(root), github.pullRequests(root), github.issues(root)]);
      const open = prs.prs.filter((pr) => pr.state === 'OPEN');
      const list = (items: { number: number; title: string; url: string }[]) => items.slice(0, 20).map((item) => `- ${item.number} ${item.title} ${item.url}`).join('\n') || '- none';
      return [
        `${path.basename(root)} is on ${folder.branch ?? 'no branch'}.`,
        `Open pull requests:\n${prs.error ?? list(open)}`,
        `Open issues:\n${issues.error ?? list(issues.issues.filter((issue) => issue.state === 'OPEN'))}`
      ].join('\n');
    },
    remember: async (bot, { text }) => {
      if (bot.memory.length >= BOT_LIMITS.memories) throw new Error('Your memory is full. Forget something first.');
      const id = await this.ctx.editBot(bot.id, (draft) => {
        const entry = { id: newId('mem'), text, by: 'bot' as const, at: this.ctx.now() };
        draft.memory.push(entry);
        return entry.id;
      });
      return `Remembered as ${id}. The user can see and edit it.`;
    },
    forget: async (bot, { memory }) => {
      const gone = await this.ctx.editBot(bot.id, (draft) => {
        const before = draft.memory.length;
        draft.memory = draft.memory.filter((entry) => entry.id !== memory);
        return draft.memory.length < before;
      });
      if (!gone) throw new Error('You don’t remember anything under that id.');
      return 'Forgotten.';
    },
    follow_up: async (bot, { in: spec, note }) => {
      if (Number(spec.slice(0, -1)) * (spec.endsWith('h') ? 60 : 1) > 24 * 60) throw new Error('Follow up within 24 hours.');
      this.canBeWoken(bot);
      await this.ctx.deps.routines.add(this.chat(bot), { name: 'Follow-up', kind: 'in', spec, prompt: `You asked to be woken to check on this: ${note}` });
      return `You’ll be woken in ${spec}.`;
    },
    schedule: async (bot, { name, every, at, task }) => {
      this.canBeWoken(bot);
      const routine = await this.ctx.deps.routines.add(this.chat(bot), { name, kind: every ? 'every' : 'at', spec: every ?? at ?? '', prompt: task });
      await this.ctx.update((draft) => { draft.schedules.push(routine.id); });
      return `Set up ${routine.id}. The user can pause or remove it under Routines.`;
    },
    list_routines: async (bot) => {
      const rows = await this.repeating(this.chat(bot));
      return rows.map(({ id, name, kind, spec, paused }) =>
        `${id} ${JSON.stringify(name)} ${kind} ${spec} (${paused ? 'paused' : 'active'})`).join('\n') || 'No repeating routines.';
    },
    delete_routine: async (bot, { id }) => {
      const chat = this.chat(bot);
      if (!(await this.repeating(chat)).some((row) => row.id === id)) throw new Error('Routine not found.');
      if (!this.byUser(bot)) throw new Error('Only the user can ask to delete repeating work.');
      await this.ctx.deps.routines.remove(chat, id);
      await this.ctx.update((draft) => { draft.schedules = draft.schedules.filter((entry) => entry !== id); });
      return `Deleted ${id}.`;
    },
    suggest: async (bot, { project, title, reason, brief }) => {
      if (bot.proactivity !== 'suggest' && this.wakes.origin(bot.id) !== 'user') throw new Error('The user turned suggestions off for you.');
      const projectRoot = this.project(bot, project);
      const same = (text: string) => normal(text) === normal(title);
      const open = this.ctx.state.suggestions.filter((entry) => entry.botId === bot.id);
      if (open.some((entry) => entry.state === 'never' && same(entry.title))) throw new Error('The user asked not to be offered this again.');
      const waiting = open.filter((entry) => entry.state === 'open');
      if (waiting.some((entry) => same(entry.title))) throw new Error('This suggestion is already waiting for the user.');
      if (waiting.length >= BOT_LIMITS.suggestions) throw new Error(`${BOT_LIMITS.suggestions} suggestions are already waiting for the user.`);
      const id = newId('sug');
      await this.ctx.update((draft) => {
        draft.suggestions = [...draft.suggestions.slice(-199), { id, botId: bot.id, title, reason, projectRoot, brief, state: 'open', at: this.ctx.now() }];
      });
      this.ctx.deps.sessions.postCard(this.chat(bot), { text: `Suggestion: ${title}`, botSuggestion: id });
      return 'The user sees it as a card with Start, Not now and Don’t suggest this. Don’t repeat it in words.';
    },
    ask_decision: async (bot, { question, why, options, recommended, many, job }) => this.decisions.ask(bot, {
      question, why, recommended: recommended - 1, ...(many ? { many } : {}), ...(job ? { jobId: this.own(bot, job).id } : {}),
      options: options.map(({ label, does, start_job: starts, effort: at, continue_job: goesOn }) => ({ label, does, ...(goesOn ? { goesOn } : {}), ...(starts ? { starts: { projectRoot: this.project(bot, starts.project), title: starts.title } } : {}), ...(at ? { effort: at } : {}) }))
    }),
    withdraw_decision: async (bot, { decision }) => this.decisions.withdraw(bot, decision),
    nothing_to_report: async (bot) => {
      if (!this.wakes.staySilent(bot.id)) throw new Error('The user wrote to you, so answer them.');
      return 'Fine. End your turn now without writing anything.';
    }
  };

  private byUser(bot: Bot): boolean { return this.wakes.origin(bot.id) === 'user'; }

  /** The user wrote this turn's message, or let this very job go on. */
  private onTheirWord(bot: Bot, job: BotJob): boolean { return this.byUser(bot) || this.decisions.letsGoOn(bot.id, job.id); }

  /** A reminder or routine for a conversation the app may not prompt would be skipped, so none is set. */
  private canBeWoken(bot: Bot): void {
    if (userTurnsOnly(bot)) throw new Error('Nothing can wake this conversation: Antigravity takes only the user’s own messages. Say that you look again when the user next writes.');
  }

  /** The user's message this turn answers. */
  private async said(bot: Bot): Promise<Said | undefined> {
    const id = this.wakes.answering(bot.id);
    const item = id ? (await this.ctx.deps.sessions.transcript(this.chat(bot))).find((entry) => entry.id === id) : undefined;
    return item?.kind === 'user' ? { item: item.id, text: item.text } : undefined;
  }

  private async repeating(chat: string) {
    const rows = await this.ctx.deps.routines.list(chat);
    return rows.filter((row) => row.sessionId === chat && row.kind !== 'in' && this.ctx.state.schedules.includes(row.id));
  }

  private chat(bot: Bot): string {
    if (!bot.chatSessionId) throw new Error('This conversation is gone.');
    return bot.chatSessionId;
  }

  private async readJob(job: BotJob, bot: Bot): Promise<string> {
    const parts = [this.jobs.line(job, bot), `Brief: ${shorten(job.brief, 1500)}`];
    for (const sessionId of job.sessionIds) {
      const items = await this.ctx.deps.sessions.transcript(sessionId);
      const replies = items.flatMap((item) => item.kind === 'assistant' && item.phase !== 'commentary' && item.text.trim() ? [item.text] : []).slice(-3);
      if (replies.length) parts.push(`Latest replies${job.sessionIds.length > 1 ? ` from session ${job.sessionIds.indexOf(sessionId) + 1}` : ''}:\n${replies.map((reply) => shorten(reply, 4000)).join('\n---\n')}`);
    }
    if (job.worktree && (!job.ended || job.cleanup?.state === 'blocked' && await onDisk(job.worktree.path))) {
      const { path: cwd, base } = job.worktree;
      const [stat, state] = await Promise.all([base ? git(cwd, ['diff', '--stat', `${base}...HEAD`]) : undefined, checkoutState(cwd)]);
      if (stat?.code === 0) parts.push(`Committed changes:\n${shorten(stat.stdout, 3000) || 'none'}`);
      if (state.changed?.length) parts.push(`Uncommitted files: ${state.changed.slice(0, 20).join(', ')}`);
    }
    if (job.pr) {
      const facts = await this.ctx.deps.github.facts({ url: job.pr.url });
      if (facts) parts.push(`Pull request ${facts.url}: ${facts.state}, checks ${facts.checks}${facts.conflicts ? ', has conflicts' : ''}${facts.decision ? `, review ${facts.decision}` : ''}.${facts.comments.length ? `\nLast comments:\n${facts.comments.slice(-5).map((comment) => commentText(comment, 1000)).join('\n')}` : ''}`);
    }
    return parts.join('\n\n');
  }
}
