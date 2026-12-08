import type { z } from 'zod';
import type { BotError, BotErrorCode, BotResult } from '../../shared/bots';
import type { ScriptedBotRunner, PublishScriptedEvent } from '../bots/scripted-seam';
import { BotService } from '../bots/service';
import { BotFault, BotStore, botRequest } from '../bots/store';
import type { SharedSkillsStore } from '../shared-skills';
import type { HandlerContext } from './context';
import type { Logger } from '../log';

export async function recoverBotsAtStartup(status: () => Promise<unknown>, log: Logger) {
  try {
    const result = await status();
    if (result && typeof result === 'object' && 'error' in result && result.error) log('warn', 'Vocs Bots recovery unavailable.');
  } catch {
    log('warn', 'Vocs Bots recovery unavailable.');
  }
}

const messages: Record<BotErrorCode, string> = {
  preview_off: 'Enable the Vocs Bots gated preview to manage bots.',
  invalid_request: 'Invalid Vocs Bots request.',
  not_found: 'Bot profile or managed session not found.',
  session_unavailable: 'The managed session could not be launched. Its reservation was retained.' ,
  version_conflict: 'This bot changed. Reload it before saving or starting work.',
  archived: 'This bot is archived.',
  skill_unavailable: 'A selected skill revision is not available and reviewed. Reload the Shared Skills catalog.',
  store_unavailable: 'Private bot data could not be read or validated. Bot changes are blocked.',
  unsupported_schema: 'This version of Vocs Code cannot read the private bot data format.',
  follow_up_failed: 'The change was saved, but a follow-up step failed. Refresh Vocs Bots to check the saved state.',
  write_failed: 'Private bot data could not be saved. No changes were committed.',
  action_conflict: 'This action ID is already in use with a different request.',
  check_required: 'Check the interrupted job before using this host again.'
};

function failure(error: unknown): BotError {
  const code = error instanceof BotFault ? error.code : 'store_unavailable';
  return { code, message: messages[code] };
}

function validate<S extends z.ZodType, T>(schema: S, run: (request: z.output<S>) => Promise<T>): (raw: unknown) => Promise<BotResult<T>> {
  return async (raw) => {
    try {
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw new BotFault('invalid_request');
      return { ok: true, value: await run(parsed.data) };
    } catch (error) {
      return { ok: false, error: failure(error) };
    }
  };
}

export function registerBotHandlers({ deps, handle }: HandlerContext, skills: () => SharedSkillsStore, scripted?: ScriptedBotRunner, publish?: PublishScriptedEvent): void {
  let service: BotService | undefined;
  const bots = () => service ??= new BotService(new BotStore(deps.desktop.userDataPath()), { list: () => skills().list(), resolve: (name) => skills().resolve(name) }, deps.sessions, scripted, publish, deps.log);
  const validated = <S extends z.ZodType, T>(schema: S, run: (request: z.output<S>) => Promise<T>) => validate(schema, async (request) => {
    await bots().ready();
    return run(request);
  });
  const readStatus = validated(botRequest.none, () => bots().status());
  handle('bots:status', async (request) => {
    const result = await readStatus(request);
    return result.ok ? result.value : { enabled: false, error: result.error };
  });
  handle('bots:setPreview', validated(botRequest.preview, ({ enabled }) => bots().setPreview(enabled)));
  handle('bots:snapshot', validated(botRequest.none, () => bots().snapshot()));
  handle('bots:catalog', validated(botRequest.none, () => bots().catalog()));
  handle('bots:template', validated(botRequest.template, ({ id }) => bots().template(id)));
  handle('bots:create', validated(botRequest.profile, (input) => bots().create(input)));
  handle('bots:edit', validated(botRequest.edit, (input) => bots().edit(input)));
  handle('bots:archive', validated(botRequest.archive, (input) => bots().archive(input)));
  handle('bots:memoryEdit', validated(botRequest.memoryEdit, (input) => bots().memoryEdit(input)));
  handle('bots:forget', validated(botRequest.forget, (input) => bots().forget(input)));
  handle('bots:preflight', validated(botRequest.draft, (input) => bots().preflight(input)));
  handle('bots:start', validated(botRequest.start, (input) => bots().start(input)));
  handle('bots:chat', validated(botRequest.chat, (input) => bots().chat(input)));
  handle('bots:history', validated(botRequest.session, ({ sessionId }) => bots().history(sessionId)));
  handle('bots:stop', validated(botRequest.session, ({ sessionId }) => bots().stop(sessionId)));
  handle('bots:clearCheck', validated(botRequest.session, ({ sessionId }) => bots().clearCheck(sessionId)));
  handle('bots:revokeGrant', validated(botRequest.revokeGrant, (input) => bots().revokeGrant(input)));
}
