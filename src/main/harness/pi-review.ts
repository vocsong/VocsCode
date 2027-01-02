/** What a review on Pi starts with, and what is settled before one may: the model, who gets the code, and what would hold it. */
import { isEffortLevel } from '../../shared/harness-meta';
import type { AppSettings, EffortLevel, ModelRef, PiRuntime } from '../../shared/types';
import type { PiModel } from './pi-models';
import { piThinkingLevel, PI_ENV_KEYS } from './pi-models';
import type { selectPiRuntime } from './pi-runtime';
import { makeReviewProfile, piRoute, piSignInHold, readPiFile, readProjectSettings, text } from './pi-sign-in';
import { shortId } from '../util/async';
import { clearReviewFolders, reviewFolder } from './review-folder';
import type { HarnessContext, ReviewContext } from './types';

/** Shared launch isolation only. Review and compute have separate authorization gates. */
export type IsolatedPi = Pick<ReviewContext, 'route' | 'prompt'> & { gate: Pick<ReviewContext['gate'], 'tools' | 'root'> };

export interface PiReviewSettings { held?: string; model?: ModelRef; effort?: EffortLevel }

/** What a job's Pi sessions take from Pi's own settings, by value: a reviewer's process loads nothing that file names. Or why it can't run. */
export async function piReviewSettings(settings: Pick<AppSettings, 'pi'>, runtime: PiRuntime | undefined, model: ModelRef | undefined, projectRoots: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<PiReviewSettings> {
  if (runtime !== 'sdk' && settings.pi.extraArgs?.length) return { held: 'Settings → Harnesses adds arguments of your own to Pi. They could load more than a reviewer may have, and a reviewer can’t leave them out without changing how Pi is set up.' };
  let file: Record<string, unknown>;
  let projects: Record<string, unknown>[];
  try {
    [file, projects] = await Promise.all([readPiFile('settings.json', env), Promise.all(projectRoots.map(readProjectSettings))]);
  } catch {
    return { held: 'Pi’s settings.json can’t be read, so the app can’t tell how Pi is set up.' };
  }
  if (!model && [file, ...projects].some(({ enabledModels }) => Array.isArray(enabledModels) && enabledModels.length)) return { held: 'Pi’s settings limit the models (enabledModels), so the app can’t tell which one Pi would take. Choose a model for this bot.' };
  if (!model && projects.some((project) => project.defaultProvider || project.defaultModel)) return { held: 'The project’s own Pi settings choose a model, which a reviewer doesn’t load. Choose a model for this bot.' };
  const [provider, id] = [text(file.defaultProvider), text(file.defaultModel)];
  const chosen = model ?? (provider && id ? { provider, model: id } : undefined);
  if (!chosen?.provider) return { held: 'Neither the bot nor Pi’s settings name a model, so the app can’t tell who would get the code. Choose a model for this bot.' };
  const held = await piSignInHold(chosen, projectRoots, env);
  return { ...(held ? { held } : {}), model: chosen, ...(isEffortLevel(file.defaultThinkingLevel) ? { effort: file.defaultThinkingLevel } : {}) };
}

/** Who gets what a Pi session reads, and through whom. Held where the app can't name the address. */
export async function piSendsTo(settings: Pick<AppSettings, 'providers'>, model: ModelRef, env: NodeJS.ProcessEnv = process.env): Promise<{ held?: string; name: string; route: string }> {
  const name = settings.providers.find(({ id }) => id === model.provider)?.name ?? model.provider;
  try {
    const { address, proxy, route } = await piRoute(model, env);
    const hostOf = (url: string) => URL.canParse(url) && new URL(url).host || 'an address that can’t be read';
    const shown = `${address ? `${name} (${hostOf(address)})` : name}${proxy ? ` through the proxy ${hostOf(proxy)}` : ''}`;
    if (proxy && !(URL.canParse(proxy) && /^https?:/i.test(proxy))) return { held: 'The proxy set for Pi can’t be read, so the app can’t tell who the code would pass through.', name: shown, route };
    return { ...(address ? {} : { held: `The app doesn’t know the address of ${model.provider}, so it can’t tell who would get the code. Use this model once in Pi, or set its baseUrl in Pi’s models.json.` }), name: shown, route };
  } catch {
    return { held: 'Pi’s models.json, models-store.json or settings.json can’t be read, so the app can’t tell who would get the code.', name, route: '' };
  }
}

const AGREED = 'Where the code would go has changed since you agreed to this review. Start it again.';

/** Pi says what it really chose. It can take another model than it was asked for, and it alone knows the final address. */
export async function assertReviewModel<T extends Pick<ReviewContext, 'route'>>(review: T, asked: ModelRef | undefined, got: PiModel | undefined, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!asked || got?.provider !== asked.provider || got.id !== asked.model) throw new Error(`Pi started with ${got ? `${got.provider}/${got.id}` : 'no model'}, not with the model of this review. No code was sent.`);
  const { address, route } = await piRoute(asked, env);
  const { baseUrl } = got as { baseUrl?: unknown };
  if (!address || review.route !== route || baseUrl !== address) throw new Error(AGREED);
  // An address with a gap in it is filled in later, from something nobody was shown.
  if (typeof baseUrl !== 'string' || !URL.canParse(baseUrl) || /[{}$]/.test(baseUrl)) throw new Error('Pi doesn’t say where it would send the code. No code was sent.');
}

/** Pi's options for a process that has its own four read tools, the app's gate and nothing else. An older Pi refuses to start on one it doesn't know. */
const ONLY_READING = ['--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-themes', '--no-approve'];

/** Command, arguments and environment. No profile override, server, instruction, saved conversation or argument of the user takes part. */
export async function reviewLaunch(ctx: HarnessContext, review: IsolatedPi, selected: ReturnType<typeof selectPiRuntime>, sessionDir: string, env: NodeJS.ProcessEnv): Promise<{ command: string; args: string[]; removePromptFiles: () => Promise<void> }> {
  const { config } = ctx.session();
  const { model } = config;
  const { held } = await piReviewSettings(ctx.settings(), selected.mode, model, [config.projectRoot]);
  if (held) throw new Error(held);
  const goesTo = model && await piSendsTo(ctx.settings(), model);
  if (goesTo?.held) throw new Error(goesTo.held);
  if (!model || goesTo?.route !== review.route) throw new Error(AGREED);
  // Windows takes a variable in any case, so another spelling would count beside these.
  const own = ['NODEFAULTCURRENTDIRECTORYINEXEPATH', 'RIPGREP_CONFIG_PATH', 'PI_OFFLINE'];
  for (const key of Object.keys(env)) if (own.includes(process.platform === 'win32' ? key.toUpperCase() : key)) delete env[key];
  if (ctx.authorizeCompute) env.VOCS_CODE_COMPUTE = review.gate.root;
  else env.VOCS_CODE_REVIEW = JSON.stringify({ root: review.gate.root, prompt: review.prompt });
  // Pi starts its search tool by name, in the folder it searches; Windows would look for it there first.
  env.NoDefaultCurrentDirectoryInExePath = '1';
  // Pi would otherwise fetch tools as it starts, and a newer model list with other addresses.
  env.PI_OFFLINE = '1';
  const folder = reviewFolder(ctx.tempDir ?? sessionDir);
  const removePromptFiles = () => clearReviewFolders([folder], (text) => {
    ctx.log('warn', text);
    ctx.emit({ type: 'item.upsert', item: { id: shortId('i_'), kind: 'info', ts: Date.now(), level: 'warn', text } });
  });
  try {
    await makeReviewProfile(folder, model, env, review.route);
    return { ...await command(ctx, review, selected, sessionDir, env), removePromptFiles };
  } catch (error) {
    await removePromptFiles();
    throw error;
  }
}

async function command(ctx: HarnessContext, review: IsolatedPi, selected: ReturnType<typeof selectPiRuntime>, sessionDir: string, env: NodeJS.ProcessEnv): Promise<{ command: string; args: string[] }> {
  const { model } = ctx.session().config;
  if (!model) throw new Error(AGREED);
  const level = piThinkingLevel(ctx.effort());
  if (selected.mode === 'sdk') return selected.launch({ mode: 'session', sessionDir, model, thinkingLevel: level, review: { tools: review.gate.tools } });
  for (const [provider, name] of Object.entries(PI_ENV_KEYS)) {
    if (ctx.authorizeCompute && provider !== model.provider) continue;
    const key = env[name] ? undefined : await ctx.getApiKey(provider);
    if (key) env[name] = key;
  }
  return {
    command: selected.bin.path,
    args: ['--mode', 'rpc', '-e', ctx.runtime.resource('pi', 'vocs-code-approvals.ts'), ...ONLY_READING, '--tools', review.gate.tools.join(','), '--provider', model.provider, '--model', model.model, ...(level ? ['--thinking', level] : [])]
  };
}
