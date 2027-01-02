/**
 * The real app with a bot's world around it: a project with a bare remote, a stand-in for the GitHub
 * CLI over that remote, and a scripted model that real Claude Code (or Pi) processes talk to.
 */
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import type { IpcChannel, IpcRequest, IpcResponse } from '../../src/shared/ipc';
import { MCP_BUILTIN_IDS } from '../../src/shared/types';
import { expectQuietWindow, isolatedEnv, seedSettings } from '../e2e-ui';
import { scriptedModel, type ModelAnswer, type ModelTurn, type ScriptedModel } from './scripted-model';

const root = path.resolve(__dirname, '../..');
const require = createRequire(import.meta.url);
const windows = process.platform === 'win32';

export const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export const there = (target: string): Promise<boolean> => fs.lstat(target).then(() => true, () => false);

export interface GitHubState {
  repo: string;
  next: number;
  prs: { number: number; url: string; title: string; state: string; headRefName: string; [key: string]: unknown }[];
  /** What the closing check of the one CI run saved. */
  matrix?: unknown;
  issues: object[];
  /** Whether the check on every pull request is still running. */
  checking?: boolean;
}

export interface BotsApp {
  dir: string;
  project: string;
  origin: string;
  model: ScriptedModel;
  app: ElectronApplication;
  win: Page;
  invoke<K extends IpcChannel>(channel: K, request: IpcRequest<K>): Promise<IpcResponse<K>>;
  github(): Promise<GitHubState>;
  setGithub(change: (state: GitHubState) => void): Promise<void>;
  /** `closed`: it is gone already, however that came about. */
  relaunch(how?: { closed: boolean }): Promise<void>;
  close(): Promise<void>;
}

export interface BotsAppOptions {
  answer: (turn: ModelTurn) => ModelAnswer | Promise<ModelAnswer>;
  /** Files of the project's first commit. */
  files?: Record<string, string>;
  projectName?: string;
  settings?: Record<string, unknown>;
  env?: Record<string, string>;
  /** `pi` needs an installed Pi. */
  harness?: 'claude' | 'pi';
  /** Install an offline ACP responder and record the job briefs in agy-prompts.jsonl. */
  scriptedAgy?: boolean;
}

export async function launchBotsApp({ answer, files = {}, projectName = 'desktop', settings = {}, env: extra = {}, harness = 'claude', scriptedAgy }: BotsAppOptions): Promise<BotsApp> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-bots-app-')));
  const [userData, home, bin, project, origin] = ['data', 'home', 'bin', projectName, 'origin.git'].map((name) => path.join(dir, name)) as [string, string, string, string, string];
  for (const folder of [userData, bin, project, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) await fs.mkdir(folder, { recursive: true });
  const model = await scriptedModel(answer);

  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(project, 'init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'Bots test'], ['user.email', 'bots@example.invalid'], ['core.autocrlf', 'false'], ['commit.gpgsign', 'false']] as const) git(project, 'config', key, value);
  for (const [name, text] of Object.entries({ '.gitignore': 'node_modules/\n.vocs-code/\n', 'README.md': `# ${projectName}\n`, ...files })) {
    await fs.mkdir(path.dirname(path.join(project, name)), { recursive: true });
    await fs.writeFile(path.join(project, name), text);
  }
  git(project, 'add', '-A');
  git(project, 'commit', '-qm', 'Start');
  git(project, 'remote', 'add', 'origin', origin);
  git(project, 'push', '-q', '-u', 'origin', 'main');

  const hub = path.join(dir, 'github.json');
  await fs.writeFile(hub, JSON.stringify({ repo: `acme/${projectName}`, next: 1, prs: [], issues: [] } satisfies GitHubState));
  const fake = path.join(root, 'tests', 'fixtures', 'gh-bare-remote.cjs');
  // Git Bash, which runs an agent's commands on Windows, needs the shell script; the app needs the .cmd.
  const slashes = (value: string) => value.replaceAll('\\', '/');
  await fs.writeFile(path.join(bin, 'gh'), `#!/bin/sh\nexec '${slashes(process.execPath)}' '${slashes(fake)}' '${slashes(dir)}' "$@"\n`, { mode: 0o755 });
  if (windows) await fs.writeFile(path.join(bin, 'gh.cmd'), `@"${process.execPath}" "${fake}" "${dir}" %*\r\n`);

  const agy = path.join(bin, windows ? 'agy.cmd' : 'agy');
  if (scriptedAgy) {
    const script = path.join(root, 'tests', 'support', 'bot-agy.cjs');
    // Don't re-parse the JSON --settings argument in cmd.
    await fs.writeFile(agy, windows ? `@echo off\r\n"${process.execPath}" "${script}" %1\r\n`
      : `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });
    extra = { ...extra, BOT_AGY_LOG: path.join(dir, 'agy-prompts.jsonl') };
  }

  await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, {
    ...(scriptedAgy ? { binaries: { agy } } : {}),
    providers: [
      { id: 'scripted', kind: 'anthropic', name: 'Scripted', baseUrl: model.url, enabled: true, hasApiKey: false, models: [{ id: 'claude-sonnet-4-6', provider: 'scripted', displayName: 'Sonnet (scripted)' }] },
      { id: 'scripted-pi', kind: 'lmstudio', name: 'Scripted for Pi', baseUrl: `${model.url}/v1`, enabled: true, hasApiKey: false, models: [{ id: 'scripted', provider: 'scripted-pi', displayName: 'Scripted', supportedEfforts: ['low', 'medium', 'high'] }] }
    ],
    defaultHarness: harness, defaultModelByHarness: { claude: { provider: 'scripted', model: 'claude-sonnet-4-6' }, pi: { provider: 'scripted-pi', model: 'scripted' } }, defaultPermissionMode: 'full-auto',
    agent: { enabled: false }, knowledge: { prime: false, autoDistill: false }, mcpDisabledBuiltins: MCP_BUILTIN_IDS.filter((id) => id !== 'vocs-bots'), gitSetupSkipped: [project],
    sidebarView: 'recent', ...settings
  }));

  if (harness === 'pi') {
    // Pi knows a provider only from its own profile.
    const profile = path.join(home, '.pi', 'agent');
    await fs.mkdir(profile, { recursive: true });
    await fs.writeFile(path.join(profile, 'auth.json'), JSON.stringify({ 'scripted-pi': { type: 'api_key', key: 'fixture-not-a-credential' } }));
    await fs.writeFile(path.join(profile, 'models.json'), JSON.stringify({ providers: { 'scripted-pi': { baseUrl: `${model.url}/v1`, api: 'openai-completions', models: [{ id: 'scripted', name: 'Scripted', reasoning: true, input: ['text', 'image'] }] } } }));
  }
  const env = isolatedEnv(userData, {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'), PI_CODING_AGENT_DIR: path.join(home, '.pi', 'agent'), GH_CONFIG_DIR: path.join(home, 'gh'),
    // The loopback model accepts anyone; Claude Code still wants a credential before it starts.
    ANTHROPIC_AUTH_TOKEN: 'fixture-not-a-credential', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', ...extra
  });
  for (const key of ['ELECTRON_RENDERER_URL', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'GH_TOKEN', 'GITHUB_TOKEN', 'CODEX_API_KEY', 'CURSOR_API_KEY', 'GOOGLE_API_KEY']) if (!(key in extra)) delete env[key];
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  env[pathKey] = `${bin}${path.delimiter}${env[pathKey] ?? ''}`;

  const start = async (): Promise<{ app: ElectronApplication; win: Page }> => {
    const app = await electron.launch({
      executablePath: require('electron') as string,
      args: [extra.COMPUTE_FIXTURE ? path.join(root, 'tests/support/compute-app.mjs') : path.join(root, 'out', 'main', 'index.js'), `--user-data-dir=${userData}`, ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : [])],
      env, timeout: 60_000
    });
    try {
      const win = await app.firstWindow();
      await win.waitForSelector('.brand', { timeout: 60_000 });
      await expectQuietWindow(app);
      return { app, win };
    } catch (error) {
      await app.close().catch(() => undefined);
      throw error;
    }
  };
  const clean = async () => {
    await model.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
  const first = await start().catch(async (error: unknown) => { await clean(); throw error; });
  const world: BotsApp = {
    dir, project, origin, model, ...first,
    invoke: (channel, request) => world.win.evaluate(([name, value]) => window.harness.invoke(name as never, value as never), [channel, request] as const) as never,
    github: async () => JSON.parse(await fs.readFile(hub, 'utf8')) as GitHubState,
    setGithub: async (change) => {
      const state = await world.github();
      change(state);
      await fs.writeFile(hub, JSON.stringify(state));
    },
    relaunch: async ({ closed } = { closed: false }) => {
      if (!closed) await world.app.close();
      Object.assign(world, await start());
    },
    close: async () => {
      await world.app.close().catch(() => undefined);
      await clean();
    }
  };
  return world;
}
