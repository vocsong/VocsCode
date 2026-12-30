/** What in a Pi setup decides where a model's requests go and how Pi signs in there. A reviewer's process loads no extension, so it can't follow all of it. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ModelRef } from '../../shared/types';
import { piAgentDir } from '../harness-homes';
import { piPath } from './pi-path';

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

const ownModel = (provider: Json, id: string): Json => list(provider.models).map(record).findLast((entry) => entry.id === id) ?? {};

/** The address of this model: the user's own, else the one in the model list Pi keeps. Undefined: nobody can name it before Pi runs. */
async function addressOf(model: ModelRef, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const provider = record(record((await readPiFile('models.json', env)).providers)[model.provider]);
  return text(ownModel(provider, model.model).baseUrl) ?? text(provider.baseUrl)
    ?? text(ownModel(record((await readPiFile('models-store.json', env))[model.provider]), model.model).baseUrl);
}

const PROXIES = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY'];

/** Where a request for this model goes, and through which proxy. `route` is what a review is held to. */
export async function piRoute(model: ModelRef, env: NodeJS.ProcessEnv): Promise<{ address?: string; proxy?: string; route: string }> {
  const [address, settings] = await Promise.all([addressOf(model, env), readPiFile('settings.json', env)]);
  const set = PROXIES.map((name) => Object.entries(env).find(([key, value]) => key.toUpperCase() === name && value)?.[1] ?? '');
  const own = text(settings.httpProxy)?.trim() ?? '';
  const proxy = [...set.slice(0, 3), own].find(Boolean);
  return { ...(address ? { address } : {}), ...(proxy ? { proxy } : {}), route: ['pi', model.provider, address ?? '', ...(proxy ? [JSON.stringify([...set, own])] : [])].join(' ') };
}

/** Pi puts the address of these together from the sign-in or the environment, so nobody can name it before it runs. */
const MADE_UP_LATER = /^(?:github-copilot|azure|amazon-bedrock|google-vertex|cloudflare|radius|llama)/;
const MADE_UP_API = /azure|bedrock|vertex/;
/** A value Pi gets by running a command. It does so for every provider as it starts, whichever model it is to use. */
const hasCommand = (value: unknown): boolean => typeof value === 'string' ? value.startsWith('!') : !!value && typeof value === 'object' && Object.values(value).some(hasCommand);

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
  if (provider.startsWith('kimi') && (env.KIMI_CODE_OAUTH_HOST || env.KIMI_OAUTH_HOST)) return 'An environment variable changes where Pi signs in to Kimi, so the app can’t tell who would get the sign-in.';
  let stated: Json;
  let signIn: Json;
  let command: string | undefined;
  try {
    const [providers, signIns] = [record((await readPiFile('models.json', env)).providers), await readPiFile('auth.json', env)];
    stated = record(providers[provider]);
    signIn = record(signIns[provider]);
    command = Object.entries({ ...providers, ...signIns }).map(([name]) => name).find((name) => hasCommand(providers[name]) || hasCommand(signIns[name]));
  } catch {
    return 'Pi’s models.json or auth.json can’t be read, so the app can’t tell how you sign in.';
  }
  const own = ownModel(stated, model.model);
  if (MADE_UP_API.test(text(own.api) ?? text(stated.api) ?? '') || stated.oauth) return unknown;
  if (command) return `Pi signs in to ${command} by running a command of yours, and does so in every session. A reviewer may run nothing, so it can’t start.`;
  if (Object.keys(record(signIn.env)).length || text(signIn.baseUrl) || text(signIn.enterpriseUrl)) return `Pi’s saved sign-in for ${provider} can change the address, so the app can’t tell beforehand who would get the code.`;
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
