/** What in a Pi setup decides where a model's requests go and how Pi signs in there. A reviewer's process loads no extension, so it can't follow all of it. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ModelRef } from '../../shared/types';
import { piAgentDir } from '../harness-homes';
import { piPath } from './pi-path';
import { makeReviewFolder, writeReviewFile } from './review-folder';

type Json = Record<string, unknown>;
export const record = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
export const text = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

const profileOf = (env: NodeJS.ProcessEnv): string => path.resolve(piAgentDir({ env }));

/** Pi allows line comments and trailing commas in its files. A missing file is an empty one. */
async function readJson(file: string): Promise<Json> {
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
export const readPiFile = (name: string, env: NodeJS.ProcessEnv): Promise<Json> => readJson(path.join(profileOf(env), name));
export const readProjectSettings = (projectRoot: string): Promise<Json> => readJson(path.join(projectRoot, '.pi', 'settings.json'));

const ownModel = (provider: Json, id: string): Json | undefined => list(provider.models).map(record).findLast((entry) => entry.id === id);

/** Where Pi sends to for the providers it brings along, as of 1.8.0. One that has moved since is noticed at launch, when Pi says its own. */
const BUILT_IN: Record<string, string> = {
  anthropic: 'https://api.anthropic.com', baseten: 'https://inference.baseten.co/v1', cerebras: 'https://api.cerebras.ai/v1', deepseek: 'https://api.deepseek.com', google: 'https://generativelanguage.googleapis.com/v1beta',
  groq: 'https://api.groq.com/openai/v1', huggingface: 'https://router.huggingface.co/v1', 'kimi-coding': 'https://api.kimi.com/coding/v1', minimax: 'https://api.minimax.io/anthropic', mistral: 'https://api.mistral.ai',
  moonshotai: 'https://api.moonshot.ai/v1', nvidia: 'https://integrate.api.nvidia.com/v1', openai: 'https://api.openai.com/v1', 'openai-codex': 'https://chatgpt.com/backend-api', openrouter: 'https://openrouter.ai/api/v1',
  together: 'https://api.together.ai/v1', xai: 'https://api.x.ai/v1', zai: 'https://api.z.ai/api/coding/paas/v4'
};

/** Of a provider's models on OpenRouter, Claude's own format has another address. */
const builtIn = ({ provider, model }: ModelRef): string | undefined => provider === 'openrouter' && /^~?anthropic\/[^:]+$/.test(model) ? 'https://openrouter.ai/api' : Object.hasOwn(BUILT_IN, provider) ? BUILT_IN[provider] : undefined;

const some = (from: Json, names: readonly string[]): Json => Object.fromEntries(names.filter((name) => from[name] !== undefined).map((name) => [name, from[name]]));
const LIMITS = ['name', 'reasoning', 'thinkingLevelMap', 'input', 'inputLimits', 'cost', 'promptCache', 'contextWindow', 'maxTokens', 'samplingParams', 'samplingParamsByThinkingLevel', 'headers', 'compat'];

/**
 * What the user's Pi folder says of one provider and model, value by value. This is what is checked, shown and handed to
 * a reviewer, so it doesn't matter which of two entries of the same name Pi itself would take.
 */
/** Offline preflight; Pi must also confirm the exact available model before the first prompt. */
export async function computePiAccess(model: ModelRef, env: NodeJS.ProcessEnv) {
  const found = await providerOf(model, env);
  if (runsCommand(found) || goesElsewhere(found)) return false;
  const { signIn } = found;
  if (signIn.type === 'oauth') return !!text(signIn.access) && Number(signIn.expires) > Date.now() + LASTS_MS;
  const key = text(signIn.key) || text(found.provider.apiKey);
  return !!key && (!/^[A-Z_][A-Z0-9_]*$/.test(key) || !!env[key]);
}

interface PiProvider { provider: Json; model?: Json; override?: Json; listed?: Json; listedAt: Json; signIn: Json; /** The sign-in brings variables along, which can say another address. */ hasEnv: boolean; oauth: boolean; httpProxy?: string }
async function providerOf({ provider: name, model: id }: ModelRef, env: NodeJS.ProcessEnv): Promise<PiProvider> {
  const [models, store, auth, settings] = await Promise.all(['models.json', 'models-store.json', 'auth.json', 'settings.json'].map((file) => readPiFile(file, env)));
  const [stated, kept, signIn] = [record(record(models?.providers)[name]), record(store?.[name]), record(auth?.[name])];
  const [own, override, listed] = [ownModel(stated, id), record(stated.modelOverrides)[id], ownModel(kept, id)];
  const httpProxy = text(settings?.httpProxy)?.trim();
  return {
    provider: some(stated, ['name', 'baseUrl', 'api', 'apiKey', 'headers', 'authHeader', 'compat']), oauth: stated.oauth !== undefined,
    ...(own ? { model: { id, ...some(own, ['api', 'baseUrl', ...LIMITS]) } } : {}), ...(override === undefined ? {} : { override: some(record(override), LIMITS) }),
    ...(listed ? { listed: { id, provider: name, ...some(listed, ['type', 'output', 'api', 'baseUrl', ...LIMITS]) } } : {}), listedAt: some(kept, ['lastModified', 'checkedAt']),
    // An account's own details are plain values. Nothing else is one of them.
    signIn: Object.fromEntries(Object.entries(signIn).filter(([, value]) => typeof value !== 'object')), hasEnv: Object.keys(record(signIn.env)).length > 0, ...(httpProxy ? { httpProxy } : {})
  };
}
/** Everything in it that Pi would get by running a command. */
const runsCommand = ({ provider, model, override, listed, signIn }: PiProvider): boolean => [provider.apiKey, provider.headers, model?.headers, override?.headers, listed?.headers, signIn.key].some(hasCommand);
/** Something in it can make up another address than the one it states. */
const goesElsewhere = ({ provider, model, signIn, hasEnv, oauth }: PiProvider): boolean => oauth || hasEnv || !!text(signIn.baseUrl) || !!text(signIn.enterpriseUrl) || MADE_UP_API.test(text(model?.api) ?? text(provider.api) ?? '');

const PROXIES = ['https_proxy', 'http_proxy', 'all_proxy', 'no_proxy'];
/** The proxy for this address, as Pi chooses it. It knows no ALL_PROXY. */
function proxyFor(address: string, env: NodeJS.ProcessEnv, own: string | undefined): string | undefined {
  const get = (name: string) => env[name]?.trim() || Object.entries(env).find(([key, value]) => key.toLowerCase() === name && value?.trim())?.[1]?.trim();
  const { protocol, hostname, port } = new URL(address);
  const spared = (get('no_proxy') ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean).some((entry) => {
    const [, host = '', only] = /^(.*?)(?::(\d+))?$/.exec(entry.replace(/^\*?\./, '')) ?? [];
    return entry === '*' || (!only || only === (port || (protocol === 'https:' ? '443' : '80'))) && (hostname === host || hostname.endsWith(`.${host}`));
  });
  const plain = get('http_proxy') || own;
  return spared ? undefined : protocol === 'https:' ? get('https_proxy') || own || plain : plain;
}

/** Where a request for this model goes, and through which proxy. `route` is what a review is held to. No address: nobody can name it before Pi runs. */
export async function piRoute(model: ModelRef, env: NodeJS.ProcessEnv): Promise<ReturnType<typeof routeOf>> {
  return routeOf(model, await providerOf(model, env), env);
}

function routeOf(ref: ModelRef, { provider, model, listed, httpProxy }: PiProvider, env: NodeJS.ProcessEnv): { address?: string; proxy?: string; route: string } {
  const address = text(model?.baseUrl) ?? text(provider.baseUrl) ?? text(listed?.baseUrl) ?? builtIn(ref);
  if (!address || !URL.canParse(address)) return { route: ['pi', ref.provider].join(' ') };
  const proxy = proxyFor(address, env, httpProxy);
  return { address, ...(proxy ? { proxy } : {}), route: ['pi', ref.provider, address, ...(proxy ? [proxy] : [])].join(' ') };
}

/**
 * A Pi folder of the reviewer's own, with one provider, one model and one sign-in, so that nothing else of the user's
 * takes part, is run or is changed as Pi starts. The sign-in is a file, because Pi takes a subscription's from nowhere
 * else, and a variable would also reach every program Pi starts. It can't be renewed from here: that would end the user's own.
 * Changes `env` to use it, and to go through the proxy that was named or through none.
 */
export async function makeReviewProfile(dir: string, model: ModelRef, env: NodeJS.ProcessEnv, agreed?: string): Promise<void> {
  const found = await providerOf(model, env);
  const { proxy, route } = routeOf(model, found, env);
  // Read once more than for the check, so checked once more.
  if (runsCommand(found) || goesElsewhere(found) || agreed !== undefined && route !== agreed) throw new Error('How Pi is set up has changed since you agreed to this review. Start it again.');
  const bin = path.join(profileOf(env), 'bin');
  await makeReviewFolder(dir);
  const put = (name: string, value: Json) => writeReviewFile(dir, name, value);
  const only = (value: Json): Json => Object.keys(value).length ? { [model.provider]: value } : {};
  // These alone are no provider to Pi.
  const named = Object.keys(found.provider).some((key) => key !== 'name' && key !== 'api') || found.model || found.override;
  await put('models.json', { providers: !named ? {} : only({ ...found.provider, ...(found.model ? { models: [found.model] } : {}), ...(found.override ? { modelOverrides: { [model.model]: found.override } } : {}) }) });
  await put('models-store.json', only(found.listed ? { ...found.listedAt, models: [found.listed] } : {}));
  await put('auth.json', only({ ...found.signIn, ...(found.signIn.type === 'oauth' ? { refresh: '' } : {}) }));
  await put('settings.json', {});
  for (const key of Object.keys(env)) if (PROXIES.includes(key.toLowerCase())) delete env[key];
  if (proxy) Object.assign(env, { HTTP_PROXY: proxy, HTTPS_PROXY: proxy });
  env.PI_CODING_AGENT_DIR = dir;
  // Pi keeps its search programs in the user's folder.
  const search = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  env[search] = [bin, env[search]].filter(Boolean).join(path.delimiter);
}

/** Pi puts the address of these together from the sign-in or the environment, so nobody can name it before it runs. */
const MADE_UP_LATER = /^(?:github-copilot|azure|amazon-bedrock|google-vertex|cloudflare|radius|llama)/;
const MADE_UP_API = /azure|bedrock|vertex/;
/** A value Pi gets by running a command. */
const hasCommand = (value: unknown): boolean => typeof value === 'string' ? value.startsWith('!') : !!value && typeof value === 'object' && Object.values(value).some(hasCommand);

/** What is left of a sign-in has to last for a review. */
const LASTS_MS = 15 * 60_000;

const CODE = /\.[cm]?[jt]sx?$/;
const REGISTERS = /registerProvider/g;
const REGISTERS_NAMED = /registerProvider\s*\(\s*(["'`])([^"'`$\\]+)\1/g;
/** More than any extension has. Then nobody can tell what is in there. */
const MOST_FILES = 5_000;

/** Whether this extension, or one in this folder, sets up the provider. Yes, too, where a name is put together or a file can't be read. */
async function setsUp(target: string, provider: string, seen = { files: 0 }): Promise<boolean> {
  let folder: boolean;
  try {
    folder = (await fs.stat(target)).isDirectory();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  if (++seen.files > MOST_FILES) return true;
  if (folder) {
    for (const name of await fs.readdir(target)) if (name !== 'node_modules' && name !== '.git' && await setsUp(path.join(target, name), provider, seen)) return true;
    return false;
  }
  if (!CODE.test(target) || /\.d\.[cm]?ts$/.test(target)) return false;
  const code = await fs.readFile(target, 'utf8');
  const named = [...code.matchAll(REGISTERS_NAMED)];
  return named.some(([, , name]) => name === provider) || [...code.matchAll(REGISTERS)].length > named.length;
}

/** The files and folders of the extensions one settings file and the folder beside it bring along. */
function extensionsOf(settings: Json, base: string, env: NodeJS.ProcessEnv): string[] {
  const own = (entry: string) => path.resolve(base, piPath(entry, env));
  return [
    path.join(base, 'extensions'),
    ...list(settings.extensions).flatMap((entry) => { const file = text(entry); return file && !/^[!+-]/.test(file) ? [own(file.replace(/[\\/]?[^\\/]*[*?].*$/, '') || '.')] : []; }),
    ...list(settings.packages).flatMap((entry) => {
      const source = text(entry) ?? text(record(entry).source);
      if (!source) return [];
      const [, name] = /^npm:(@?[^@]+)/.exec(source) ?? [];
      return [name ? path.join(base, 'npm', 'node_modules', name) : /^(?:git:|https?:|ssh:)/.test(source) ? path.join(base, 'git') : own(source)];
    })
  ];
}

/** Why a reviewer can't be sure to sign in, and send the code, where this setup would. Undefined: it can. */
export async function piSignInHold(model: ModelRef, projectRoots: readonly string[], env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const { provider } = model;
  const unknown = `Pi puts the address of ${provider} together from your sign-in or environment, so the app can’t tell beforehand who would get the code.`;
  if (MADE_UP_LATER.test(provider)) return unknown;
  let found: PiProvider;
  try {
    found = await providerOf(model, env);
  } catch {
    return 'Pi’s models.json, models-store.json, auth.json or settings.json can’t be read, so the app can’t tell how you sign in.';
  }
  const { signIn } = found;
  if (MADE_UP_API.test(text(found.model?.api) ?? text(found.provider.api) ?? '') || found.oauth) return unknown;
  if (runsCommand(found)) return `Pi signs in to ${provider} by running a command of yours. A reviewer may run nothing, so it can’t sign in that way.`;
  if (signIn.type === 'oauth' && Number(signIn.expires) < Date.now() + LASTS_MS) return `Pi’s sign-in for ${provider} runs out within a quarter of an hour, and a reviewer can’t renew it. Use ${provider} once in Pi after that, then start the review again.`;
  if (goesElsewhere(found)) return `Pi’s saved sign-in for ${provider} can change the address, so the app can’t tell beforehand who would get the code.`;
  const base = profileOf(env);
  try {
    const targets = extensionsOf(await readPiFile('settings.json', env), base, env);
    for (const root of projectRoots) targets.push(...extensionsOf(await readProjectSettings(root), path.join(root, '.pi'), env));
    for (const target of new Set(targets)) {
      if (await setsUp(target, provider)) return `A Pi extension in ${target} can set up ${provider}: its address or how Pi signs in. A reviewer loads no extensions, so it can’t follow that.`;
    }
  } catch {
    return 'Pi’s settings or extensions can’t be read, so the app can’t tell how you sign in.';
  }
  return undefined;
}
