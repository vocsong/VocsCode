import type { Bot, BotHarness } from '../shared/bots';
import type { AppSettings, ModelRef } from '../shared/types';
import type { HostBinding } from './bot-compute-host';
import { claudeProviderFor, resolveClaudeProviderEnv } from './harness/claude-provider';
import { piReviewSettings, piSendsTo } from './harness/pi-review';
import { computePiAccess } from './harness/pi-sign-in';
import { PI_ENV_KEYS } from './harness/pi-models';
import { resolveRoleSession } from './review/roles';
import type { RuntimeResolver } from './runtime';

/** Same builder selection as a local bot. Changing harnesses never carries a different
 * harness's model across. The selected host must resolve this exact pair or ask. */
export function computeChoice(bot: Bot, settings: AppSettings, override?: { runtime?: BotHarness; model?: ModelRef }) {
  const inherited = resolveRoleSession('builder', { jobHarness: bot.jobHarness }, bot, settings);
  const runtime = override?.runtime ?? inherited.harness;
  const model = override?.model ?? (runtime === inherited.harness ? inherited.model : undefined) ?? settings.defaultModelByHarness[runtime];
  if (!model?.model || !model.provider) throw Error(`Choose a provider and model for ${runtime} on this machine.`);
  return { runtime, model };
}

export function hostAvailability(runtime: Pick<RuntimeResolver, 'resolve' | 'availability'>, settings: () => AppSettings,
  apiKey: (provider: string) => Promise<string | undefined>) {
  return async (binding: HostBinding): Promise<'runtime' | 'sign-in' | 'model' | undefined> => {
    const { runtime: harness, model } = binding;
    if (harness !== 'pi' && harness !== 'claude') return 'runtime';
    if (!runtime.resolve(harness)) return 'runtime';
    const s = settings();
    try {
      if (harness === 'pi') {
        const choice = await piReviewSettings(s, 'cli', model, []);
        if (choice.held) return 'sign-in';
        if ((await piSendsTo(s, model)).held) return 'model';
        if (await computePiAccess(model, process.env)) return;
        const name = PI_ENV_KEYS[model.provider];
        return name && (process.env[name] || await apiKey(model.provider)) ? undefined : 'sign-in';
      }
      const provider = claudeProviderFor(s, model);
      if (!provider?.enabled || provider.id !== model.provider || !provider.models.some(m => m.id === model.model)) return 'model';
      const env = await resolveClaudeProviderEnv(s, provider, apiKey);
      if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return;
      if (env.ANTHROPIC_BASE_URL) return 'sign-in';
      const status = await runtime.availability('claude');
      if (!status.available) return 'runtime';
      return status.authenticated === true ? undefined : 'sign-in';
    } catch { return 'sign-in'; }
  };
}
