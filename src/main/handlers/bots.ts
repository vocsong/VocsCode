/** The owner's actions on bots. Nothing here takes a session, path or permission from the renderer on trust. */
import { z } from 'zod';
import { profileSchema } from '../bots/store';
import { computeCommand } from '../bot-compute-view';
import { BOT_LIMITS } from '../../shared/bots';
import { CRITERIA_LIMITS } from '../../shared/review';
import { OWN_LIMITS } from '../../shared/own-review';
import { AUTO_MODES, type AutoChange } from '../../shared/review-auto';
import type { IpcChannel, IpcRequest, IpcResponse } from '../../shared/ipc';
import type { BotService } from '../bots/service';
import type { HandlerContext } from './context';

type BotChannel = Extract<IpcChannel, `bots:${string}`>;

const id = z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/);
const one = z.strictObject({ id });
const what = z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('change') }), z.strictObject({ kind: z.literal('commit'), sha: z.string().regex(/^[0-9a-f]{40,64}$/) }), z.strictObject({ kind: z.literal('files'), files: z.array(z.string().min(1).max(4096)).max(OWN_LIMITS.files) })]);
const runner = z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('session') }), z.strictObject({ kind: z.literal('bot'), botId: id })]);

export function registerBotHandlers({ deps, handle }: HandlerContext): void {
  const on = <K extends BotChannel, S extends z.ZodType>(channel: K, schema: S, run: (bots: BotService, input: z.output<S>) => Promise<IpcResponse<K>> | IpcResponse<K>) =>
    handle(channel, (async (raw: IpcRequest<K>) => {
      if (!deps.bots) throw new Error('Bots are not available here.');
      const input = schema.safeParse(raw);
      if (!input.success) throw new Error(`Check the bot’s settings: ${input.error.issues[0]?.path.join(' ') || 'a value'} is not valid.`);
      await deps.bots.start();
      return run(deps.bots, input.data);
    }) as Parameters<typeof handle<K>>[1]);

  on('bots:snapshot', z.undefined(), (bots) => bots.openingSnapshot());
  on('bots:compute', z.strictObject({ id, command: computeCommand.optional() }), async (bots, input) => {
    const service = bots.desktopCompute;
    if (!service && !input.command) return null;
    try {
      if (!service) throw Error('Disabled');
      if (input.command) await service.command(input.id, input.command);
      return service.view(input.id);
    } catch { throw Error('Compute action unavailable. Check the bot, pairing, project link and machine settings.'); }
  });
  on('bots:create', profileSchema, (bots, profile) => bots.create(profile));
  on('bots:update', z.strictObject({ id, profile: profileSchema }), (bots, input) => bots.update(input.id, input.profile));
  on('bots:open', one, async (bots, input) => ({ sessionId: await bots.openChat(input.id) }));
  on('bots:fresh', one, async (bots, input) => ({ sessionId: await bots.startFresh(input.id) }));
  on('bots:archive', z.strictObject({ id, archived: z.boolean() }), (bots, input) => bots.setArchived(input.id, input.archived));
  on('bots:remove', one, (bots, input) => bots.remove(input.id));
  on('bots:memory', z.strictObject({ id, memoryId: id.optional(), text: z.string().max(BOT_LIMITS.memory) }), (bots, input) => bots.setMemory(input.id, input.text, input.memoryId));
  on('bots:job', z.strictObject({ id, action: z.enum(['stop', 'drop', 'clean', 'start', 'merge', 'ask', 'continue', 'hold', 'keep', 'remove', 'sync']), agreed: z.array(z.string()).optional() }), async (bots, input) => ({ message: await bots.jobAction(input.id, input.action, input.agreed) }));
  on('bots:reviewQuote', one, (bots, input) => bots.reviewQuote(input.id));
  on('bots:investigateQuote', z.strictObject({ id, finding: id }), (bots, input) => bots.investigationQuote(input.id, input.finding));
  on('bots:review', z.discriminatedUnion('action', [z.strictObject({ id, action: z.literal('start'), head: z.string().regex(/^[0-9a-f]{40,64}$/), agreement: z.string().regex(/^[0-9a-f]{64}$/), repair: z.boolean(), investigate: z.boolean().optional(), criteria: z.array(z.string().trim().min(1).max(CRITERIA_LIMITS.length)).max(CRITERIA_LIMITS.count).optional(), more: z.boolean().optional() }), z.strictObject({ id, action: z.literal('investigate'), finding: id, agreement: z.string().regex(/^[0-9a-f]{64}$/), more: z.boolean().optional() }), z.strictObject({ id, action: z.enum(['stop', 'pause', 'resume', 'repair', 'no-repair']) })]),
    async (bots, { id: jobId, ...action }) => ({ message: await bots.reviewAction(jobId, action) }));
  on('bots:ownReviewQuote', z.strictObject({ sessionId: id, what: what.optional(), on: runner.optional() }), (bots, input) => bots.own.quote(input.sessionId, input.what, input.on));
  on('bots:ownReview', z.strictObject({ sessionId: id, what, on: runner, agreement: z.string().regex(/^[0-9a-f]{64}$/), task: z.string().max(20_000), criteria: z.array(z.string().trim().min(1).max(CRITERIA_LIMITS.length)).max(CRITERIA_LIMITS.count) }), async (bots, input) => ({ message: await bots.own.request(input) }));
  on('bots:ownReviewAction', z.strictObject({ id, action: z.enum(['stop', 'hide', 'look']) }), async (bots, input) => {
    if (input.action === 'stop') return { message: await bots.own.stop(input.id) };
    await (input.action === 'hide' ? bots.own.hide(input.id) : bots.own.recheck(input.id));
    return { message: '' };
  });
  const criteria = z.array(z.string().trim().min(1).max(CRITERIA_LIMITS.length)).max(CRITERIA_LIMITS.count);
  const root = z.string().min(1).max(4096);
  const agreement = z.string().regex(/^[0-9a-f]{64}$/).optional();
  on('bots:autoQuote', z.discriminatedUnion('scope', [z.strictObject({ scope: z.literal('project'), key: root }), z.strictObject({ scope: z.literal('job'), key: id })]), (bots, input) => bots.autoReviewQuote(input.scope, input.key));
  on('bots:auto', z.discriminatedUnion('scope', [
    z.strictObject({ scope: z.literal('project'), key: root, mode: z.enum(AUTO_MODES), agreement, investigates: z.boolean().optional() }),
    z.strictObject({ scope: z.literal('bot'), key: id, mode: z.enum(AUTO_MODES) }),
    z.strictObject({ scope: z.literal('job'), key: id, mode: z.enum(AUTO_MODES), agreement, criteria: criteria.optional(), investigates: z.boolean().optional() })
  ]), async (bots, input) => ({ message: await bots.setAutoReview(input as AutoChange) }));
  on('bots:automation', z.strictObject({ stopped: z.boolean() }), async (bots, { stopped }) => ({ message: await (stopped ? bots.stopAutomation() : bots.allowAutomation()) }));
  on('bots:mergeQueue', z.strictObject({ on: z.boolean() }), async (bots, input) => ({ message: await bots.setMergeQueue(input.on) }));
  on('bots:tuning', z.strictObject({ reuse: z.boolean().optional(), limits: z.boolean().optional() }), async (bots, input) => ({ message: await bots.setTuning(input) }));
  on('bots:projectCosts', z.strictObject({ root }), (bots, input) => bots.projectCosts(input.root));
  on('bots:verification', one, (bots, input) => bots.verification(input.id));
  on('bots:project', z.strictObject({ root }), (bots, input) => bots.project(input.root));
  const chosen = z.string().min(1).max(250).nullable().optional();
  on('bots:projectCorrect', z.strictObject({ root, remote: chosen, target: chosen }), (bots, input) => bots.correctProject(input));
  on('bots:testMatrix', one, (bots, input) => bots.testMatrix(input.id));
  on('bots:draftRules', z.undefined(), (bots) => bots.draftRules());
  on('bots:jobWork', one, (bots, input) => bots.jobWork(input.id));
  on('bots:limit', z.strictObject({ id, action: z.enum(['continue', 'hold']) }), async (bots, input) => ({ message: await bots.limitAction(input.id, input.action) }));
  on('bots:decision', z.strictObject({ id, answer: z.strictObject({ chosen: z.array(z.number().int().min(0).max(3)).max(4), words: z.string().trim().min(1).max(BOT_LIMITS.words).optional() }).optional() }),
    (bots, input) => bots.answerDecision(input.id, input.answer));
  on('bots:suggestion', z.strictObject({ id, answer: z.enum(['started', 'later', 'never']) }), (bots, input) => bots.answerSuggestion(input.id, input.answer));
  on('bots:restore', one, async (bots, input) => ({ branch: await bots.restore(input.id) }));
  on('bots:scanLeftovers', z.strictObject({ root: z.string().min(1).max(4096) }), (bots, input) => bots.scanLeftovers(input.root));
  on('bots:removeLeftovers', z.strictObject({ scanId: z.string().max(100), ids: z.array(z.string().max(100)).max(5000) }), (bots, input) => bots.removeLeftovers(input.scanId, input.ids));
}
