/** Pi child-process launch preparation: argv/extension assembly, MCP config splitting, effort/mode files, and sanitized env. */
import { promises as fs, type Dirent } from 'node:fs';
import path from 'node:path';
import type { SupplementalModelEntry } from '../../../resources/pi/vocs-code-models';
import type { EffortLevel, ModelInfo, ModelRef, PermissionMode } from '../../shared/types';
import { expandTilde, piAgentDir, userHome } from '../harness-homes';
import { GATEWAY_SERVERS, isGatewayDefinition } from '../mcp/gateway-servers';
import { codexModelsForPi, piCatalogSupplement } from '../models/pi-catalog';
import { installPiAgentOverrides } from '../pi-agents';
import { withSessionEnv } from '../session-env';
import { errorMessage, withTimeout } from '../util/async';
import { writeJson } from '../util/fs';
import { attachmentsDir } from '../message-files';
import { piSdkEnv } from '../pi/sdk-runtime';
import { PI_ENV_KEYS, piThinkingLevel } from './pi-models';
import { piSendsTo, reviewLaunch, type IsolatedPi } from './pi-review';
import { selectPiRuntime } from './pi-runtime';
import { usesWindowsCommandShim } from './spawn';
import { sessionAppendPrompt } from './system-prompt';
import type { HarnessContext } from './types';

const PI_TOOL_PROMPT = 'Pi: prefer path (alias file_path). edit: use unique, non-overlapping edits[] or one old_string/new_string pair (new_string may be empty). replace_all:true is unsupported. bash timeout is in seconds; timeout_ms explicitly means milliseconds. Never send both or guess units.';

async function writePrivatePrompt(dir: string, name: string, text: string): Promise<string> {
  const file = path.join(dir, name);
  const handle = await fs.open(file, 'wx', 0o600);
  try { await handle.writeFile(text, 'utf8'); } finally { await handle.close(); }
  return file;
}

/** Windows takes 32,767 characters for a whole command line, and a bot's instructions can be longer than that. */
const MAX_PROMPT_ARGUMENT = 8_000;

async function appendSystemPrompt(args: string[], value: string, command: string, fallbackFile: string): Promise<void> {
  let argument = value;
  if (value.length > MAX_PROMPT_ARGUMENT || usesWindowsCommandShim(command) && /[%\r\n]/.test(value)) {
    // Pi accepts prompt-file paths. This also crosses cmd.exe without changing the prompt text.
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

/** The watcher's two tool registrations (`name: 'builder_watch'`), not a passing mention of the names. */
const WATCHER_TOOLS = [/\bname\s*:\s*["'`]builder_watch["'`]/, /\bname\s*:\s*["'`]builder_unwatch["'`]/];
const registersWatcher = (text: string) => WATCHER_TOOLS.every((tool) => tool.test(text));

/** A missing profile folder, manifest or index file is normal; anything else is worth a log line. */
const isAbsent = (e: unknown) => ['ENOENT', 'ENOTDIR', 'EISDIR'].includes((e as NodeJS.ErrnoException).code ?? '');

async function readIfPresent(file: string, log: (message: string) => void): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (e) {
    if (!isAbsent(e)) log(`could not read Pi profile extension ${file}: ${errorMessage(e)}`);
    return undefined;
  }
}

async function isPresent(file: string, log: (message: string) => void): Promise<boolean> {
  try {
    await fs.stat(file);
    return true;
  } catch (e) {
    if (!isAbsent(e)) log(`could not check Pi profile extension ${file}: ${errorMessage(e)}`);
    return false;
  }
}

/** Pi's entry rule for an extension folder: `package.json` `pi.extensions`, else `index.ts`, else `index.js`. */
async function folderExtensionEntries(dir: string, log: (message: string) => void): Promise<string[]> {
  const manifestText = await readIfPresent(path.join(dir, 'package.json'), log);
  if (manifestText !== undefined) {
    let declared: unknown;
    try {
      declared = (JSON.parse(manifestText) as { pi?: { extensions?: unknown } }).pi?.extensions;
    } catch (e) {
      log(`could not parse ${path.join(dir, 'package.json')}: ${errorMessage(e)}`);
    }
    if (Array.isArray(declared)) {
      const entries: string[] = [];
      for (const entry of declared) {
        if (typeof entry !== 'string') continue;
        const file = path.resolve(dir, entry);
        if (await isPresent(file, log)) entries.push(file);
      }
      if (entries.length) return entries;
    }
  }
  for (const index of ['index.ts', 'index.js']) {
    const file = path.join(dir, index);
    if (await isPresent(file, log)) return [file];
  }
  return [];
}

/**
 * Pi (CLI) refuses to start when two extensions register the same tool. vstack's installer and the
 * vfeature playbook copy the builder watcher into the Pi profile, so when a global profile extension
 * already registers `builder_watch`, that copy wins and the bundled one is left out. Follows the
 * CLI's own profile choice (`--agent-dir` over `PI_CODING_AGENT_DIR`, relative to the session folder;
 * `--no-extensions` loads none) and Pi's discovery: `extensions/*.ts|*.js` and one folder level.
 * Project-local and settings-listed extensions are not scanned; if one duplicates the watcher, the
 * startup failure and Pi's reason are logged.
 */
export async function piCliProfileProvidesBuilderWatch(
  opts: { env: NodeJS.ProcessEnv; cwd: string; extraArgs: readonly string[]; log: (message: string) => void }
): Promise<boolean> {
  const { extraArgs, log } = opts;
  if (extraArgs.includes('--no-extensions') || extraArgs.includes('-ne')) return false;
  let agentDir = piAgentDir({ env: opts.env });
  extraArgs.forEach((arg, index) => {
    const value = arg === '--agent-dir' ? extraArgs[index + 1] : arg.startsWith('--agent-dir=') ? arg.slice('--agent-dir='.length) : undefined;
    if (value?.trim()) agentDir = expandTilde(value.trim(), userHome(opts.env));
  });
  const dir = path.resolve(opts.cwd, agentDir, 'extensions');
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (!isAbsent(e)) log(`could not list Pi profile extensions: ${errorMessage(e)}`);
    return false;
  }
  // Pi 1.8 first resolves a manifest or index at the folder root; 0.85 lists the children. Check
  // both: a missed copy fails startup, while an extra skip only loses the watcher.
  const groups = [await folderExtensionEntries(dir, log)];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    groups.push((entry.isFile() || entry.isSymbolicLink()) && /\.(ts|js)$/.test(entry.name) ? [full]
      : entry.isDirectory() || entry.isSymbolicLink() ? await folderExtensionEntries(full, log) : []);
  }
  for (const files of groups) {
    for (const file of files) {
      if (registersWatcher((await readIfPresent(file, log)) ?? '')) return true;
    }
  }
  return false;
}

export async function piSupplementalEntries(
  ctx: HarnessContext,
  mode: 'cli' | 'sdk',
  extra?: readonly ModelInfo[]
): Promise<SupplementalModelEntry[]> {
  const cachedCodex = extra ?? (await ctx.cachedCodexModels?.().catch((e) => {
    ctx.log('debug', `cached codex models read failed: ${errorMessage(e)}`);
    return [];
  })) ?? [];
  // CLI sessions supplement both app providers and live Codex models; SDK sessions only
  // supplement live Codex models so unfiltered static models excluded by the SDK probe are not
  // injected behind the catalog's back.
  const codex = codexModelsForPi(cachedCodex);
  const supplement = mode === 'sdk' ? codex : piCatalogSupplement(ctx.settings(), codex);
  return supplement.map((m) => ({
    provider: m.provider,
    id: m.id,
    displayName: m.displayName,
    supportsImages: m.supportsImages,
    supportsReasoning: m.supportsReasoning,
    contextWindow: m.contextWindow,
    maxOutputTokens: m.maxOutputTokens,
    pricing: m.pricing
  }));
}

export async function writePiSupplementalModels(
  ctx: HarnessContext,
  modelsFile: string | null,
  mode: 'cli' | 'sdk' = 'cli',
  extra?: readonly ModelInfo[]
): Promise<SupplementalModelEntry[]> {
  if (!modelsFile) return [];
  try {
    const entries = await piSupplementalEntries(ctx, mode, extra);
    await writeJson(modelsFile, entries);
    return entries;
  } catch (e) {
    ctx.log('debug', `failed to write pi supplemental models file: ${errorMessage(e)}`);
    return [];
  }
}

export interface PreparedPiLaunch {
  computeRoute?: string;
  mode: 'sdk' | 'cli';
  command: string;
  args: string[];
  removePromptFiles?: () => Promise<void>;
  env: NodeJS.ProcessEnv;
  modeFile: string;
  effortFile: string;
  modelsFile: string;
  intendedEffort: EffortLevel | undefined;
  /** `metadata` only for a Pi SDK session whose host turned context tracing on. */
  contextTrace: ContextTraceMode;
}

export type ContextTraceMode = 'metadata' | 'off';

/**
 * Context tracing is a developer opt-in until it has a setting: `VOCS_CODE_CONTEXT_TRACE=metadata`
 * in the app's environment. The host adds the read-only observer only to Pi SDK sessions; a Pi CLI
 * child always gets `off`, so even an observer the user loads by hand stays inert.
 */
export function piContextTraceMode(mode: 'sdk' | 'cli', env: NodeJS.ProcessEnv = process.env): ContextTraceMode {
  return mode === 'sdk' && env.VOCS_CODE_CONTEXT_TRACE === 'metadata' ? 'metadata' : 'off';
}

/** Another session's servers, gateway credentials or review, which a child must never inherit. */
function dropReserved(env: NodeJS.ProcessEnv): void {
  const reserved = ['VOCS_CODE_MCP_EPHEMERAL', 'VOCS_CODE_MCP_CONFIG', 'VOCS_CODE_REVIEW', 'VOCS_CODE_COMPUTE',
    ...GATEWAY_SERVERS.flatMap(({ urlEnv, credentialEnv }) => [urlEnv, credentialEnv])];
  for (const key of Object.keys(env)) {
    if (reserved.includes(process.platform === 'win32' ? key.toUpperCase() : key)) delete env[key];
  }
}

/** A review starts from its own short list; nothing of an ordinary launch is added to it. */
async function prepareIsolated(ctx: HarnessContext, review: IsolatedPi, selected: ReturnType<typeof selectPiRuntime>, sessionDir: string, nonce: string): Promise<PreparedPiLaunch> {
  const files = { modeFile: path.join(sessionDir, 'permission-mode.txt'), effortFile: path.join(sessionDir, 'reasoning-effort.json'), modelsFile: path.join(sessionDir, 'supplemental-models.json') };
  const intendedEffort = ctx.effort();
  await writePiEffortConfig(ctx, files.effortFile, intendedEffort, ctx.session().config.model);
  // The profile's folder is made absolute for both: the review starts in a folder a commit fills.
  const env = piSdkEnv();
  dropReserved(env);
  Object.assign(env, { VOCS_CODE: '1', VOCS_CODE_PI_NONCE: nonce, VOCS_CODE_PERMISSION_MODE: 'plan', VOCS_CODE_EFFORT_FILE: files.effortFile, VOCS_CODE_CONTEXT_TRACE: 'off', VOCS_CODE_CONVERSATION_ONLY: '0' });
  const launch = await reviewLaunch(ctx, review, selected, sessionDir, env);
  return { ...files, ...launch, mode: selected.mode, intendedEffort, contextTrace: 'off', env: withSessionEnv(env, ctx.sessionId, ctx.tempDir) };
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

  if (ctx.authorizeCompute) {
    ctx.authorizeCompute();
    const model = meta.config.model;
    if (ctx.review || !model?.provider || !model.model) throw Error('Select a host Pi provider and model before running compute.');
    const target = await piSendsTo(s, model);
    if (target.held) throw Error(target.held);
    const isolated = { route: target.route, gate: { root: meta.cwd, tools: ['read', 'edit', 'write'] }, prompt: '' };
    const launch = await prepareIsolated(ctx, isolated, selected, sessionDir, opts.extensionNonce);
    return { ...launch, computeRoute: target.route };
  }
  if (ctx.review) return prepareIsolated(ctx, ctx.review, selected, sessionDir, opts.extensionNonce);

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
  const extensionPaths = ['vocs-code-approvals.ts', 'vocs-code-tools.ts', 'vocs-code-fast-mode.ts', 'vocs-code-models.ts',
    // A bot's conversation delegates through jobs, and its schedules belong to the app.
    ...(ctx.conversationOnly ? [] : ['vocs-code-subagents.ts', 'vocs-code-schedule.ts'])]
    .map((name) => ctx.runtime.resource('pi', name));
  // The SDK worker settles a duplicate watcher exactly from Pi's own conflict report.
  if (ctx.conversationOnly) {
    ctx.log('debug', '[pi] a bot conversation starts without the subagent, schedule and builder extensions');
  } else if (selected.mode === 'cli' && await piCliProfileProvidesBuilderWatch({
    env: baseEnv, cwd: meta.cwd, extraArgs: s.pi.extraArgs ?? [], log: (message) => ctx.log('warn', `[pi] ${message}`)
  })) {
    ctx.log('info', '[pi] the Pi profile already has the builder watcher; skipping the bundled copy');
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
  const modelsFile = path.join(sessionDir, 'supplemental-models.json');
  await writePiSupplementalModels(ctx, modelsFile, selected.mode);

  const env: NodeJS.ProcessEnv = { ...baseEnv, VOCS_CODE_PERMISSION_MODE: ctx.permissionMode(), VOCS_CODE_MODE_FILE: modeFile, VOCS_CODE_PI_NONCE: opts.extensionNonce, VOCS_CODE_EFFORT_FILE: effortFile, VOCS_CODE_PI_MODELS_FILE: modelsFile, VOCS_CODE_SUBAGENT_DIR: path.join(sessionDir, 'subagents'), VOCS_CODE_ATTACHMENTS_DIR: path.resolve(attachmentsDir(ctx.sessionDir)), VOCS_CODE_PROJECT_ROOT: meta.config.projectRoot, VOCS_CODE: '1' };
  // Explicit on every launch: resume and inherited parent env cannot restore stale Fast mode.
  env.VOCS_CODE_FAST_MODE = opts.fastModeRequested ? '1' : '0';
  // Explicit too, so a child never inherits another process's tracing choice.
  let contextTrace = piContextTraceMode(selected.mode);
  const observer = ctx.runtime.resource('pi', 'vocs-code-context.ts');
  // The SDK worker refuses to start when any requested extension fails to load. A missing
  // observer, or the module it imports, must leave tracing off, never stop the session.
  const present = (file: string) => fs.stat(file).then((stat) => stat.isFile(), () => false);
  if (contextTrace === 'metadata' && !(await present(observer) && await present(ctx.runtime.resource('pi', 'context-trace.ts')))) {
    ctx.log('warn', '[pi] context tracing is on but the observer extension is missing; tracing stays off');
    contextTrace = 'off';
  }
  env.VOCS_CODE_CONTEXT_TRACE = contextTrace;
  env.VOCS_CODE_CONVERSATION_ONLY = ctx.conversationOnly ? '1' : '0';
  env.VOCS_CODE_REPORTS_TO_BOT = ctx.reportsToBot ? '1' : '0';
  // Never inherit another session's MCP config or gateway capabilities.
  dropReserved(env);
  if (ephemeral.length) env.VOCS_CODE_MCP_EPHEMERAL = JSON.stringify({ servers: ephemeral });
  if (persisted.length) env.VOCS_CODE_MCP_CONFIG = mcpConfigFile;
  const common = { modeFile, effortFile, modelsFile, intendedEffort, contextTrace };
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
    return { ...common, mode: 'cli', command, args, env: withSessionEnv(env, ctx.sessionId, ctx.tempDir) };
  }

  // Keep SDK prompt text out of the worker's serialized request and process argv.
  if (mcpExtension) extensionPaths.push(mcpExtension);
  // Last of the host's extensions, so it sees every bundled rewrite; profile extensions still follow.
  if (contextTrace === 'metadata') extensionPaths.push(observer);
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
    }), env: withSessionEnv(env, ctx.sessionId, ctx.tempDir) };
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
