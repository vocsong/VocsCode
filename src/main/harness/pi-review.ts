/** What a review on Pi starts with, and what is settled before one may: the model, who gets the code, and what would hold it. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isEffortLevel } from '../../shared/harness-meta';
import type { AppSettings, EffortLevel, ModelRef, PiRuntime } from '../../shared/types';
import { piAgentDir } from '../harness-homes';
import type { PiModel } from './pi-models';
import { piThinkingLevel, PI_ENV_KEYS } from './pi-models';
import type { selectPiRuntime } from './pi-runtime';
import type { HarnessContext, ReviewContext } from './types';

type Json = Record<string, unknown>;
const record = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const text = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;

/** Pi allows line comments and trailing commas in its files. A missing file is an empty one. */
async function readPiFile(name: string, env: NodeJS.ProcessEnv): Promise<Json> {
  const file = path.join(path.resolve(piAgentDir({ env })), name);
  let content: string;
  try {
    content = await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const strings = /"(?:\\.|[^"\\])*"|\/\/[^\n]*/g;
  return record(JSON.parse(content.replace(/^\uFEFF/, '').replace(strings, (found) => found.startsWith('"') ? found : '').replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (found, tail?: string) => tail ?? found)));
}

export interface PiReviewSettings { held?: string; model?: ModelRef; effort?: EffortLevel }

/** What a job's Pi sessions take from Pi's own settings, by value: a reviewer's process loads nothing that file names. Or why it can't run. */
export async function piReviewSettings(settings: Pick<AppSettings, 'pi'>, runtime: PiRuntime | undefined, model: ModelRef | undefined, env: NodeJS.ProcessEnv = process.env): Promise<PiReviewSettings> {
  if (runtime !== 'sdk' && settings.pi.extraArgs?.length) return { held: 'Settings → Harnesses adds arguments of your own to Pi. They could load more than a reviewer may have, and a reviewer can’t leave them out without changing how Pi is set up.' };
  let file: Json;
  try {
    file = await readPiFile('settings.json', env);
  } catch {
    return { held: 'Pi’s settings.json can’t be read, so the app can’t tell how Pi is set up.' };
  }
  const [provider, id] = [text(file.defaultProvider), text(file.defaultModel)];
  const chosen = model ?? (provider && id ? { provider, model: id } : undefined);
  if (!chosen?.provider) return { held: 'Neither the bot nor Pi’s settings name a model, so the app can’t tell who would get the code. Choose a model for this bot.' };
  return { model: chosen, ...(isEffortLevel(file.defaultThinkingLevel) ? { effort: file.defaultThinkingLevel } : {}) };
}

/** The address Pi's own models file gives this model, if any. */
async function statedAddress(model: ModelRef, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const provider = record(record((await readPiFile('models.json', env)).providers)[model.provider]);
  const own = Array.isArray(provider.models) ? provider.models.map(record).find(({ id }) => id === model.model) : undefined;
  return text(own?.baseUrl) ?? text(provider.baseUrl);
}

/** Who gets what a Pi session reads. Pi knows the address of a provider it brings along; one the user set is part of what is agreed. */
export async function piSendsTo(settings: Pick<AppSettings, 'providers'>, model: ModelRef, env: NodeJS.ProcessEnv = process.env): Promise<{ held?: string; name: string; route: string }> {
  const name = settings.providers.find(({ id }) => id === model.provider)?.name ?? model.provider;
  try {
    const address = await statedAddress(model, env);
    const host = address && (URL.canParse(address) ? new URL(address).host : 'an address that can’t be read');
    return { name: host ? `${name} (${host})` : name, route: ['pi', model.provider, address ?? ''].join(' ') };
  } catch {
    return { held: 'Pi’s models.json can’t be read, so the app can’t tell who would get the code.', name, route: '' };
  }
}

const AGREED = 'Where the code would go has changed since you agreed to this review. Start it again.';

/** Pi says what it really chose. It can take another model than it was asked for, and it alone knows the final address. */
export async function assertReviewModel(review: ReviewContext, asked: ModelRef | undefined, got: PiModel | undefined, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!asked || got?.provider !== asked.provider || got.id !== asked.model) throw new Error(`Pi started with ${got ? `${got.provider}/${got.id}` : 'no model'}, not with the model of this review. No code was sent.`);
  const address = await statedAddress(asked, env);
  if (review.route !== ['pi', asked.provider, address ?? ''].join(' ') || address && (got as { baseUrl?: unknown }).baseUrl !== address) throw new Error(AGREED);
}

/** Pi's options for a process that has its own four read tools, the app's gate and nothing else. An older Pi refuses to start on one it doesn't know. */
const ONLY_READING = ['--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-themes', '--no-approve'];

/** Command, arguments and environment. No profile override, server, instruction, saved conversation or argument of the user takes part. */
export async function reviewLaunch(ctx: HarnessContext, review: ReviewContext, selected: ReturnType<typeof selectPiRuntime>, sessionDir: string, env: NodeJS.ProcessEnv): Promise<{ command: string; args: string[] }> {
  const { config } = ctx.session();
  const { model } = config;
  const { held } = await piReviewSettings(ctx.settings(), selected.mode, model);
  if (held) throw new Error(held);
  if (!model || (await piSendsTo(ctx.settings(), model)).route !== review.route) throw new Error(AGREED);
  env.VOCS_CODE_REVIEW = JSON.stringify({ root: review.gate.root, prompt: review.prompt });
  // Pi starts its search tool by name, in the folder it searches; Windows would look for it there first.
  env.NoDefaultCurrentDirectoryInExePath = '1';
  // Could make ripgrep follow links or start another program.
  delete env.RIPGREP_CONFIG_PATH;
  const level = piThinkingLevel(ctx.effort());
  if (selected.mode === 'sdk') return selected.launch({ mode: 'session', sessionDir, model, thinkingLevel: level, review: { tools: review.gate.tools } });
  for (const [provider, name] of Object.entries(PI_ENV_KEYS)) {
    const key = env[name] ? undefined : await ctx.getApiKey(provider);
    if (key) env[name] = key;
  }
  return {
    command: selected.bin.path,
    args: ['--mode', 'rpc', '-e', ctx.runtime.resource('pi', 'vocs-code-approvals.ts'), ...ONLY_READING, '--tools', review.gate.tools.join(','), '--provider', model.provider, '--model', model.model, ...(level ? ['--thinking', level] : [])]
  };
}
