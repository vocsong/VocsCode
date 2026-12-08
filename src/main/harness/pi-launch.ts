/** Pi child-process launch preparation: argv/extension assembly, MCP config splitting, effort/mode files, and sanitized env. */
import { promises as fs, type Dirent } from 'node:fs';
import path from 'node:path';
import type { EffortLevel, ModelRef, PermissionMode } from '../../shared/types';
import { piAgentDir } from '../harness-homes';
import { GATEWAY_SERVERS, isGatewayDefinition } from '../mcp/gateway-servers';
import { installPiAgentOverrides } from '../pi-agents';
import { withSessionId } from '../session-env';
import { errorMessage, withTimeout } from '../util/async';
import { piSdkEnv } from '../pi/sdk-runtime';
import { PI_ENV_KEYS, piThinkingLevel } from './pi-models';
import { selectPiRuntime } from './pi-runtime';
import { usesWindowsCommandShim } from './spawn';
import { sessionAppendPrompt } from './system-prompt';
import type { HarnessContext } from './types';

const PI_TOOL_PROMPT = 'Pi tools: prefer path (file_path is accepted). edit uses edits[]; a single old_string/new_string pair is accepted, including empty new_string. replace_all:true is unsupported: use unique non-overlapping edits. bash timeout is seconds; timeout_ms explicitly means milliseconds. Never send both timeout fields or guess their units.';

async function writePrivatePrompt(dir: string, name: string, text: string): Promise<string> {
  const file = path.join(dir, name);
  const handle = await fs.open(file, 'wx', 0o600);
  try { await handle.writeFile(text, 'utf8'); } finally { await handle.close(); }
  return file;
}

async function appendSystemPrompt(args: string[], value: string, command: string, fallbackFile: string): Promise<void> {
  let argument = value;
  if (usesWindowsCommandShim(command) && /[%\r\n]/.test(value)) {
    // Pi accepts prompt-file paths. This crosses cmd.exe without changing the prompt text.
    await fs.writeFile(fallbackFile, value, 'utf8');
    argument = fallbackFile;
  }
  args.push('--append-system-prompt', argument);
}

/**
 * Persist the effort the user chose so the bundled extension can forward it to OpenRouter. pi
 * clamps a level against the model's bundled map before each request, and that map can lag
 * OpenRouter's live catalog (it hides `low`/`max` and promotes `max` to `xhigh` for DeepSeek).
 * Only levels the live catalog advertises are written; anything else clears the file so pi's own
 * mapping stands.
 */
export async function writePiEffortConfig(
  ctx: HarnessContext,
  effortFile: string | null,
  effort: EffortLevel | undefined,
  model: ModelRef | undefined
): Promise<void> {
  if (!effortFile) return;
  const provider = model ? ctx.settings().providers.find((p) => p.kind === 'openrouter' && p.id === model.provider) : undefined;
  const supported = provider?.models.find((m) => m.id === model?.model)?.supportedEfforts;
  const payload = model && effort && supported?.includes(effort) ? { provider: model.provider, model: model.model, effort } : null;
  try {
    await fs.writeFile(effortFile, JSON.stringify(payload), 'utf8');
  } catch (e) {
    ctx.log('warn', `failed to write pi reasoning effort file: ${errorMessage(e)}`);
  }
}

export async function writePiPermissionMode(ctx: HarnessContext, modeFile: string | null, mode: PermissionMode): Promise<void> {
  // The approvals extension re-reads this file before every tool call.
  if (!modeFile) return;
  try {
    await fs.writeFile(modeFile, mode, 'utf8');
  } catch (e) {
    // Surface the failure: silently keeping the old mode active would grant or withhold
    // permissions behind the user's back.
    ctx.log('warn', `failed to write permission mode file: ${errorMessage(e)}`);
  }
}

const BUILDER_WATCH_TOOL = /["'`]builder_watch["'`]/;

/**
 * Pi refuses to start when two extensions register the same tool. vstack's installer and the
 * vfeature playbook copy the builder watcher into the Pi profile, so when a global extension there
 * already registers `builder_watch`, that copy wins and the bundled one is left out. This follows
 * Pi's own discovery: `<agentDir>/extensions/*.ts|*.js` and `<agentDir>/extensions/<dir>/index.ts|index.js`.
 */
export async function piProfileProvidesBuilderWatch(agentDir: string, log: (message: string) => void): Promise<boolean> {
  const dir = path.join(agentDir, 'extensions');
  // A profile without that folder, or a folder extension without an index file, is normal.
  const absent = (e: unknown) => ['ENOENT', 'ENOTDIR', 'EISDIR'].includes((e as NodeJS.ErrnoException).code ?? '');
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (!absent(e)) log(`could not list Pi profile extensions: ${errorMessage(e)}`);
    return false;
  }
  const candidates = entries.flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if ((entry.isFile() || entry.isSymbolicLink()) && /\.(ts|js)$/.test(entry.name)) return [full];
    if (entry.isDirectory() || entry.isSymbolicLink()) return [path.join(full, 'index.ts'), path.join(full, 'index.js')];
    return [];
  });
  for (const file of candidates) {
    try {
      if (BUILDER_WATCH_TOOL.test(await fs.readFile(file, 'utf8'))) return true;
    } catch (e) {
      if (!absent(e)) log(`could not read Pi profile extension ${file}: ${errorMessage(e)}`);
    }
  }
  return false;
}

export interface PreparedPiLaunch {
  mode: 'sdk' | 'cli';
  command: string;
  args: string[];
  removePromptFiles?: () => Promise<void>;
  env: NodeJS.ProcessEnv;
  modeFile: string;
  effortFile: string;
  intendedEffort: EffortLevel | undefined;
}

export async function preparePiLaunch(
  ctx: HarnessContext,
  opts: { extensionNonce: string; fastModeRequested: boolean }
): Promise<PreparedPiLaunch> {
  const meta = ctx.session();
  const s = ctx.settings();
  const intendedEffort = ctx.effort();
  const selected = selectPiRuntime(s.pi, ctx.runtime, meta.config.piRuntime);
  const sessionDir = selected.mode === 'sdk' ? path.resolve(ctx.sessionDir, 'pi') : path.join(ctx.sessionDir, 'pi');
  await fs.mkdir(sessionDir, { recursive: true });

  if (selected.mode === 'cli') {
    // Keep the legacy pi-subagents override and usage setup on CLI only. The SDK's bundled
    // subagents discover their definitions without changing the shared profile.
    await installPiAgentOverrides({
      cwd: meta.cwd,
      log: (level, message) => ctx.log(level, `[pi] ${message}`)
    });
  }

  const mcpServers = (await ctx.mcpServers()).map(({ def }) => def);
  // The bridge consumes gateway definitions from the launch environment, never the file.
  // Exclude incomplete gateway definitions from the file, too.
  const gatewayServers = mcpServers.filter((server) => GATEWAY_SERVERS.some((gateway) => isGatewayDefinition(server, gateway)));
  const ephemeral = gatewayServers;
  const persisted = mcpServers.filter((server) => !gatewayServers.includes(server));
  const baseEnv = selected.mode === 'sdk' ? piSdkEnv() : process.env;
  const extensionPaths = ['vocs-code-approvals.ts', 'vocs-code-tools.ts', 'vocs-code-fast-mode.ts', 'vocs-code-subagents.ts', 'vocs-code-schedule.ts']
    .map((name) => ctx.runtime.resource('pi', name));
  const agentDir = piAgentDir({ env: baseEnv });
  if (await piProfileProvidesBuilderWatch(agentDir, (message) => ctx.log('warn', `[pi] ${message}`))) {
    ctx.log('info', `[pi] using the builder watcher from ${path.join(agentDir, 'extensions')}; skipping the bundled copy`);
  } else {
    extensionPaths.push(ctx.runtime.resource('skills', 'vfeature', 'pi', 'builder-wake.ts'));
  }
  const mcpExtension = mcpServers.length ? ctx.runtime.resource('pi', 'vocs-code-mcp.ts') : undefined;
  const mcpConfigFile = path.join(sessionDir, 'mcp.json');
  if (persisted.length) await fs.writeFile(mcpConfigFile, JSON.stringify({ servers: persisted }, null, 2) + '\n', 'utf8');
  else await fs.rm(mcpConfigFile, { force: true }); // A resumed/disabled session may still have the older generated file.
  const level = piThinkingLevel(intendedEffort);
  const append = sessionAppendPrompt(meta, await ctx.appInstructions?.());

  const modeFile = path.join(sessionDir, 'permission-mode.txt');
  await fs.writeFile(modeFile, ctx.permissionMode(), 'utf8');
  const effortFile = path.join(sessionDir, 'reasoning-effort.json');
  await writePiEffortConfig(ctx, effortFile, intendedEffort, meta.config.model);

  const env: NodeJS.ProcessEnv = { ...baseEnv, VOCS_CODE_PERMISSION_MODE: ctx.permissionMode(), VOCS_CODE_MODE_FILE: modeFile, VOCS_CODE_PI_NONCE: opts.extensionNonce, VOCS_CODE_EFFORT_FILE: effortFile, VOCS_CODE_SUBAGENT_DIR: path.join(sessionDir, 'subagents'), VOCS_CODE_PROJECT_ROOT: meta.config.projectRoot, VOCS_CODE: '1' };
  // Explicit on every launch: resume and inherited parent env cannot restore stale Fast mode.
  env.VOCS_CODE_FAST_MODE = opts.fastModeRequested ? '1' : '0';
  // Never inherit another session's MCP config or gateway capabilities.
  const reservedEnv = ['VOCS_CODE_MCP_EPHEMERAL', 'VOCS_CODE_MCP_CONFIG',
    ...GATEWAY_SERVERS.flatMap(({ urlEnv, credentialEnv }) => [urlEnv, credentialEnv])];
  for (const key of Object.keys(env)) {
    if (reservedEnv.includes(process.platform === 'win32' ? key.toUpperCase() : key)) delete env[key];
  }
  if (ephemeral.length) env.VOCS_CODE_MCP_EPHEMERAL = JSON.stringify({ servers: ephemeral });
  if (persisted.length) env.VOCS_CODE_MCP_CONFIG = mcpConfigFile;
  const common = { modeFile, effortFile, intendedEffort };
  const { model } = meta.config;
  const { piSessionFile } = meta.harnessRef;
  if (selected.mode === 'cli') {
    const args = ['--mode', 'rpc', ...extensionPaths.flatMap((ext) => ['-e', ext]), '--session-dir', sessionDir];
    if (mcpExtension) args.push('-e', mcpExtension);
    if (piSessionFile) args.push('--session', piSessionFile);
    if (model?.provider) args.push('--provider', model.provider);
    if (model) args.push('--model', model.model);
    if (level) args.push('--thinking', level);
    const command = selected.bin.path;
    if (append) await appendSystemPrompt(args, append, command, path.join(sessionDir, 'append-system-prompt.txt'));
    await appendSystemPrompt(args, PI_TOOL_PROMPT, command, path.join(sessionDir, 'tool-system-prompt.txt'));
    args.push(...(s.pi.extraArgs ?? []));
    for (const [pid, envKey] of Object.entries(PI_ENV_KEYS)) {
      if (!env[envKey]) {
        const key = await ctx.getApiKey(pid);
        if (key) env[envKey] = key;
      }
    }
    return { ...common, mode: 'cli', command, args, env: withSessionId(env, ctx.sessionId) };
  }

  // Keep SDK prompt text out of the worker's serialized request and process argv.
  if (mcpExtension) extensionPaths.push(mcpExtension);
  const promptDir = await fs.mkdtemp(path.join(sessionDir, 'prompt-'));
  const removePromptFiles = () => fs.rm(promptDir, { recursive: true, force: true }).catch(() => {
    ctx.log('warn', 'Could not remove private Pi launch prompt files.');
  });
  try {
    const promptFiles = append ? [await writePrivatePrompt(promptDir, 'append-system-prompt.txt', append)] : [];
    promptFiles.push(await writePrivatePrompt(promptDir, 'tool-system-prompt.txt', PI_TOOL_PROMPT));
    return { ...common, mode: 'sdk', removePromptFiles, ...selected.launch({
      mode: 'session', sessionDir, sessionFile: piSessionFile, model, thinkingLevel: level,
      extensionPaths: extensionPaths.map((ext) => path.resolve(ext)), appendSystemPromptFiles: promptFiles,
    }), env: withSessionId(env, ctx.sessionId) };
  } catch (error) {
    await removePromptFiles();
    throw error;
  }
}

/** Windows names cmd.exe in ENOENT even if the saved working directory is missing; check the folder. */
export async function checkMissingPiSessionDir(cwd: string): Promise<boolean> {
  return withTimeout(fs.stat(cwd), 1_000, 'Pi session folder check').then(
    (stat) => !stat.isDirectory(),
    (e: NodeJS.ErrnoException) => e.code === 'ENOENT' || e.code === 'ENOTDIR'
  );
}
