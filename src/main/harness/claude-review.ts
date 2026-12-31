/** What a review on Claude starts with: who gets the code and through whom, a short list of variables, and a Claude Code folder of its own. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AccountInfo } from '@anthropic-ai/claude-agent-sdk';
import { ANTHROPIC_DEFAULT_BASE_URL } from '../../shared/providers';
import { claudeConfigDir, claudeStateFile } from '../harness-homes';
import { writeJson } from '../util/fs';
import { APP_ID } from './claude-provider';

type Env = Record<string, string | undefined>;
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
/** Windows takes a variable in any spelling. */
const named = (key: string): string => process.platform === 'win32' ? key.toUpperCase() : key;

/** All a reviewer's process gets of the app's environment: the computer's own variables, and an address, sign-in and model as the user is shown them. */
const PASSED = /^(?:PATH|PATHEXT|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|ALLUSERSPROFILE|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|OS|PROCESSOR_\w+|NUMBER_OF_PROCESSORS|USER|USERNAME|LOGNAME|SHELL|LANG|LC_\w+|TZ|TMPDIR|TEMP|TMP|DISABLE_(?:AUTOUPDATER|TELEMETRY|ERROR_REPORTING)|ANTHROPIC_(?:BASE_URL|API_KEY|AUTH_TOKEN|MODEL|SMALL_FAST_MODEL|DEFAULT_\w+_MODEL))$/;
/** These change who gets the code or how Claude Code signs in, in a way the app can't name. */
const NOT_FOLLOWED = /^(?:ANTHROPIC_(?:UNIX_SOCKET|CUSTOM_HEADERS|PROFILE|CONFIG_DIR|IDENTITY_\w+|FEDERATION_\w+)|CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY))$/;
const PROXY_NAMES = ['https_proxy', 'http_proxy', 'all_proxy'];

/** Names, never values: a proxy or a header can hold a password. */
export function reviewEnvHold(env: NodeJS.ProcessEnv): string | undefined {
  const name = Object.keys(env).find((key) => NOT_FOLLOWED.test(named(key)) && env[key]?.trim() && !/^(?:0|false|no|off)$/i.test(env[key]?.trim() ?? ''));
  if (name) return `The variable ${name} changes where Claude Code sends the code or how it signs in, so the app can’t tell who would get it.`;
  const certificate = Object.keys(env).find((key) => named(key) === 'NODE_EXTRA_CA_CERTS' && env[key]?.trim());
  if (certificate) return `The variable ${certificate} makes Claude Code trust a certificate of its own. A reviewer isn’t given it, so it may not be able to connect.`;
  const proxy = Object.keys(env).find((key) => PROXY_NAMES.includes(key.toLowerCase()) && env[key]?.trim() && !isWeb(env[key]?.trim() ?? ''));
  return proxy ? `The proxy in the variable ${proxy} can’t be read, so the app can’t tell who the code would pass through.` : undefined;
}
const isWeb = (url: string): boolean => /^https?:/i.test(url) && URL.canParse(url);

/** The one proxy for this address. Only this one is handed over, so it doesn't matter which of several Claude Code itself would take. */
function proxyFor(address: string, env: NodeJS.ProcessEnv): string | undefined {
  const get = (name: string) => Object.entries(env).find(([key, value]) => key.toLowerCase() === name && value?.trim())?.[1]?.trim();
  if (!URL.canParse(address)) return undefined;
  const { protocol, hostname, port } = new URL(address);
  const spared = (get('no_proxy') ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean).some((entry) => {
    const [, host = '', only] = /^(.*?)(?::(\d+))?$/.exec(entry.replace(/^\*?\./, '')) ?? [];
    return entry === '*' || (!only || only === (port || (protocol === 'https:' ? '443' : '80'))) && (hostname === host || hostname.endsWith(`.${host}`));
  });
  return spared ? undefined : PROXY_NAMES.map(get).find(Boolean);
}

/** `route`: what a review is held to. */
export function reviewRoute(address: string, env: NodeJS.ProcessEnv = process.env): { proxy?: string; route: string } {
  const proxy = proxyFor(address, env);
  return { ...(proxy ? { proxy } : {}), route: [address, ...(proxy ? [proxy] : [])].join(' ') };
}

export function reviewEnv(env: NodeJS.ProcessEnv = process.env): Env {
  const held = reviewEnvHold(env);
  if (held) throw new Error(held);
  return { ...Object.fromEntries(Object.entries(env).filter(([key]) => PASSED.test(named(key))).map(([key, value]) => [named(key), value])), CLAUDE_AGENT_SDK_CLIENT_APP: APP_ID };
}

async function readState(env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  for (const file of claudeStateFiles(env)) {
    try {
      return record(JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`Claude Code’s file ${file} can’t be read, so the app can’t tell how you sign in.`, { cause: error });
    }
  }
  return {};
}
/** Claude Code takes the older name first. */
export const claudeStateFiles = (env: NodeJS.ProcessEnv): string[] => [path.join(claudeConfigDir({ env }), '.config.json'), claudeStateFile({ env })];

/**
 * The last step before a launch: `env` as it will be, checked against what the user agreed to, with a Claude Code
 * folder of the reviewer's own. The user's `.claude.json` can set any variable, so it is not loaded. A subscription's
 * sign-in stays where it is and is renewed there, by Claude Code itself: no copy is made.
 */
export async function reviewLaunchEnv(env: Env, agreed: string, tempDir: string, source: NodeJS.ProcessEnv = process.env): Promise<Env> {
  const { proxy, route } = reviewRoute(env.ANTHROPIC_BASE_URL || ANTHROPIC_DEFAULT_BASE_URL, source);
  if (route !== agreed) throw new Error('Where the code would go has changed since you agreed to this review. Start it again.');
  const state = await readState(source);
  const dir = path.join(tempDir, 'claude-profile');
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  // Claude Code reads here whether Windows' own password store holds the sign-in.
  const inWindows = record(state.cachedGrowthBookFeatures).tengu_windows_credman === true;
  await writeJson(path.join(dir, '.claude.json'), { hasCompletedOnboarding: true, ...(inWindows ? { cachedGrowthBookFeatures: { tengu_windows_credman: true } } : {}) });
  // A key made by Claude Code's own sign-in lies in the file that isn't loaded. It counts only without another sign-in.
  const key = env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || typeof state.primaryApiKey !== 'string' || await signedIn(source) ? undefined : state.primaryApiKey;
  return {
    ...env, ...(key ? { ANTHROPIC_API_KEY: key } : {}), ...(proxy ? { HTTP_PROXY: proxy, HTTPS_PROXY: proxy } : {}),
    CLAUDE_CONFIG_DIR: dir,
    // Empty means the usual place.
    CLAUDE_SECURESTORAGE_CONFIG_DIR: source.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? source.CLAUDE_CONFIG_DIR ?? '',
    // A sign-in profile there can name another address.
    ANTHROPIC_CONFIG_DIR: dir
  };
}

/**
 * What Claude Code says of its sign-in as it starts, before it gets a prompt. The variable that points it to the usual
 * one is not documented, so a later version may not follow it.
 */
export function assertReviewSignIn(account: AccountInfo | undefined): void {
  const has = (source: string | undefined) => !!source && source !== 'none';
  // For a subscription it names no source at all.
  if (!account || account.tokenSource === 'none' && !has(account.apiKeySource)) throw new Error('The reviewer couldn’t use your Claude sign-in, so nothing was sent. Check that Claude Code is signed in. If it is, this version of Claude Code may keep the sign-in where a reviewer can’t reach it.');
}

async function signedIn(env: NodeJS.ProcessEnv): Promise<boolean> {
  const dir = env.CLAUDE_SECURESTORAGE_CONFIG_DIR || claudeConfigDir({ env });
  return fs.readFile(path.join(dir, '.credentials.json'), 'utf8').then((content) => !!record(JSON.parse(content)).claudeAiOauth, () => false);
}
