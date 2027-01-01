/** Questions on cards that wait for the user while the bot goes on, and what an answer allows. Only the user's own window answers one. */
import { BOT_LIMITS, optionEffect, userTurnsOnly, type Bot, type BotDecision, type BotDecisionOption } from '../../shared/bots';
import type { EffortLevel } from '../../shared/types';
import { newId, type BotContext } from './context';
import type { BotJobs } from './jobs';
import { normal } from './merge-words';
import type { BotState } from './store';
import type { BotWakes } from './wakes';

export interface DecisionInput { question: string; why: string; options: BotDecisionOption[]; recommended: number; many?: boolean; jobId?: string }

/** Runs inside every save: a question about a job that is over asks nothing any more. */
export function closeDecisions(draft: BotState): void {
  for (const decision of draft.decisions) {
    if (decision.state === 'open' && decision.jobId && draft.jobs.find(({ id }) => id === decision.jobId)?.ended !== undefined) decision.state = 'over';
  }
}

/** What the user said, in full. Their words count as written by them; an option counts for exactly what it says. */
function answerOf({ id, question, options, answer }: BotDecision, about: string | undefined): string {
  const chosen = (answer?.chosen ?? []).flatMap((index) => options[index] ?? []);
  const effects = chosen.flatMap((option) => optionEffect(option, about) ?? []);
  return [
    `You asked: “${question}” (${id})`,
    ...chosen.map(({ label, does }) => `The user chose “${label}”: ${does}`),
    ...(answer?.words ? [`The user wrote: ${answer.words}`] : []),
    ...(chosen.length ? [effects.length ? `That allows: ${effects.join('. ')}. Once, and no other new work.` : 'That allows no new job, no higher effort, and nothing past a limit or a hold.'] : [])
  ].join('\n');
}

const textOf = ({ label, does }: BotDecisionOption): string => `${label}. ${does}`;

/** Whether the answer lets the job it is about go on. “Leave it” does not. */
const goesOn = ({ options, answer }: BotDecision): boolean =>
  !!answer?.words || !!answer?.chosen.some((index) => options[index]?.goesOn || !options[index]?.starts && options[index]?.effort);

export class BotDecisions {
  constructor(private readonly ctx: BotContext, private readonly jobs: BotJobs, private readonly wakes: BotWakes) {}

  open(botId: string): BotDecision[] { return this.ctx.state.decisions.filter((entry) => entry.botId === botId && entry.state === 'open'); }

  async ask(bot: Bot, input: DecisionInput): Promise<string> {
    if (userTurnsOnly(bot)) throw new Error('An answer to such a card can’t wake you here. Ask with your own ask_question tool instead.');
    const chat = bot.chatSessionId;
    if (!chat) throw new Error('This conversation is gone.');
    const byUser = this.wakes.origin(bot.id) === 'user';
    const same = (entry: BotDecision) => entry.botId === bot.id && normal(entry.question) === normal(input.question);
    const id = newId('dec');
    await this.ctx.update((draft) => {
      if (!byUser && draft.decisions.findLast(same)?.state === 'dismissed') throw new Error('The user dismissed this question. Don’t ask it again until they bring it up.');
      const open = draft.decisions.filter((entry) => entry.botId === bot.id && entry.state === 'open' && !same(entry));
      if (open.length >= BOT_LIMITS.decisions) throw new Error(`${BOT_LIMITS.decisions} questions already wait for the user. Take back one that matters less with withdraw_decision: ${open.map((entry) => `${entry.id} “${entry.question}”`).join(', ')}`);
      if (input.jobId && draft.jobs.find((job) => job.id === input.jobId)?.ended) throw new Error('That job already ended.');
      for (const entry of draft.decisions) if (entry.state === 'open' && same(entry)) entry.state = 'replaced';
      const old = new Set(draft.decisions.filter((entry) => entry.state !== 'open' && !draft.events.some((event) => event.answers === entry.id)).slice(0, -199));
      draft.decisions = draft.decisions.filter((entry) => !old.has(entry));
      draft.decisions.push({ ...input, id, botId: bot.id, state: 'open', at: this.ctx.now() });
    });
    this.ctx.deps.sessions.postCard(chat, { text: `Question: ${input.question}`, botDecision: id });
    if (!byUser) this.ctx.deps.notify(chat, bot.name, input.question, 'approval');
    const about = this.titleOf(input.jobId);
    return `${id} waits for the user as a card, and you can go on or end your turn. You get the answer in a turn of its own. Don’t repeat it in words.\n${input.options.map((option) => `“${option.label}”: ${optionEffect(option, about) ?? 'allows no new job and no higher effort'}`).join('\n')}`;
  }

  /** The app's own question about a job, on the same card. False where the bot could not be woken by the answer. */
  async askFor(botId: string, input: DecisionInput): Promise<boolean> {
    const bot = this.ctx.bot(botId);
    if (bot.archived || !bot.chatSessionId || userTurnsOnly(bot)) return false;
    await this.ask(bot, input);
    return true;
  }

  async withdraw(bot: Bot, id: string): Promise<string> {
    await this.settle(id, (decision) => {
      if (decision.botId !== bot.id) throw new Error('There is no such question.');
      decision.state = 'withdrawn';
    });
    return 'Taken back. The user is not asked any more.';
  }

  /** From the user's window only. */
  async answer(id: string, answer: NonNullable<BotDecision['answer']> | undefined): Promise<void> {
    const asked = this.find(id);
    const bot = this.ctx.bot(asked.botId);
    if (bot.archived) throw new Error('Restore this bot first.');
    if (!answer) {
      await this.wakes.tell({ botId: bot.id, key: `decision:${id}`, quiet: true, title: 'A question the user dismissed', text: `The user dismissed “${asked.question}” (${id}). That is no answer: leave it undecided, and don’t ask it again until they bring it up.` },
        (draft) => { this.openIn(draft, id).state = 'dismissed'; });
      return;
    }
    const chosen = [...new Set(answer.chosen)];
    const { words } = answer;
    if (chosen.some((index) => !asked.options[index]) || !chosen.length && !words || !asked.many && chosen.length + (words ? 1 : 0) > 1) throw new Error('Choose one of the answers.');
    // A no to merging counts at once, whatever the bot makes of it. Nothing here can be a yes.
    if (words) await this.jobs.userSaid(bot.id, words);
    if (chosen.length && asked.jobId) await this.jobs.userSaid(bot.id, chosen.flatMap((index) => asked.options[index] ?? []).map(textOf).join('\n'), asked.jobId);
    const said: BotDecision = { ...asked, answer: { chosen, ...(words ? { words } : {}) } };
    await this.wakes.tell({ botId: bot.id, key: `decision:${id}`, owed: true, answers: id, title: 'The user’s answer', text: answerOf(said, this.titleOf(asked.jobId)) }, (draft) => {
      const decision = this.openIn(draft, id);
      const asker = draft.bots.find((entry) => entry.id === bot.id);
      if (!asker || asker.archived) throw new Error('Restore this bot first.');
      decision.state = 'answered';
      decision.answer = { chosen, ...(words ? { words } : {}) };
      // Answering is writing to it, so it goes on.
      delete asker.held;
      delete asker.restored;
    });
    // Only now is it answered, and by this click.
    if (asked.jobId && goesOn(said)) await this.jobs.userWrote(bot.id, asked.jobId);
    this.wakes.userActed(bot.id);
  }

  // ---- what the answers of this turn allow ------------------------------------------------------

  private answers(botId: string): BotDecision[] {
    const ids = this.wakes.answered(botId);
    return this.ctx.state.decisions.filter((entry) => entry.botId === botId && entry.state === 'answered' && ids.includes(entry.id));
  }

  /** This turn is about an answer that lets that job go on, so what it is told now is on the user's word. */
  letsGoOn(botId: string, jobId: string): boolean { return this.answers(botId).some((entry) => entry.jobId === jobId && goesOn(entry)); }

  /** The chosen option that names this new job, or their own words. `said`: all of what they said that bears on it. `take` marks it used, in the save that starts the job. */
  start(botId: string, projectRoot: string, title: string): { effort?: EffortLevel; said: string; take: (draft: BotState) => void } {
    const answers = this.answers(botId);
    const words = answers.flatMap(({ answer }) => answer?.words ?? []).join('\n');
    const free = answers.flatMap(({ id, options, answer, started = [] }) => (answer?.chosen ?? []).flatMap((index) => {
      const option = options[index];
      return option?.starts && !started.includes(index) ? [{ id, index, option, starts: option.starts, effort: option.effort }] : [];
    }));
    const found = free.find(({ starts }) => starts.projectRoot === projectRoot && normal(starts.title) === normal(title));
    if (found) {
      return { ...(found.effort ? { effort: found.effort } : {}), said: `${textOf(found.option)}\n${words}`, take: (draft) => {
        const decision = draft.decisions.find((entry) => entry.id === found.id);
        if (!decision || decision.started?.includes(found.index)) throw new Error('That job was already started.');
        decision.started = [...decision.started ?? [], found.index];
      } };
    }
    if (words) return { said: words, take: () => undefined };
    throw new Error(free.length ? `The user’s answer allows only ${free.map(({ starts }) => `“${starts.title}” in ${starts.projectRoot}`).join(' and ')}. Use exactly that title and project.`
      : 'The user’s answer starts no new job. If one is needed, ask with ask_decision and name it in the option’s start_job.');
  }

  /** Whether an answer names this level for that job, or their own words name it. */
  allowsEffort(botId: string, level: EffortLevel, jobId?: string): boolean {
    return this.answers(botId).some(({ jobId: about, options, answer }) =>
      !!jobId && about === jobId && !!answer?.chosen.some((index) => !options[index]?.starts && options[index]?.effort === level)
      || new RegExp(`\\b${level}\\b`, 'i').test(answer?.words ?? ''));
  }

  private titleOf(jobId: string | undefined): string | undefined { return jobId ? this.ctx.findJob(jobId)?.title : undefined; }

  private find(id: string): BotDecision {
    return this.openIn(this.ctx.state, id);
  }

  private openIn(state: Readonly<BotState>, id: string): BotDecision {
    const decision = state.decisions.find((entry) => entry.id === id);
    if (decision?.state !== 'open') throw new Error('That question is not open any more.');
    return decision;
  }

  private settle(id: string, change: (decision: BotDecision) => void): Promise<void> {
    return this.ctx.update((draft) => change(this.openIn(draft, id)));
  }
}
