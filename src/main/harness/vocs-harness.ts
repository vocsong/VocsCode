/** Vocs Harness (`vh`): what its ACP session needs beyond the generic agent — launch, tiers and catalog. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isBuiltinReadOnlyTool } from '../../shared/builtin-tools';
import type { ModelInfo, PermissionMode } from '../../shared/types';
import { runCapture, type RuntimeResolver } from '../runtime';
import { writeText } from '../util/fs';
import { PROVIDER_ENV_KEYS } from './provider-env';
import { sessionAppendPrompt } from './system-prompt';
import type { HarnessContext } from './types';
import { parseVocsHarnessModels } from './vocs-harness-models';

/** `agentInfo.name` at initialize. Anything else at the configured path is not this agent. */
export const VOCS_HARNESS_AGENT = 'vocs-harness';
const NOT_FOUND = 'Vocs Harness (vh) was not found. Install it, or set its path in Settings → Harnesses.';

/**
 * The vh mode behind each tier. vh has no mode that runs commands but still asks about dangerous
 * ones, so Auto uses `acceptEdits` and the client policy answers what vh asks. Accept edits uses
 * `default`: under `acceptEdits` vh would also run a shell command that writes project files unasked.
 */
export const VOCS_HARNESS_MODES: Readonly<Record<PermissionMode, string>> = {
  plan: 'plan',
  ask: 'default',
  'accept-edits': 'default',
  auto: 'acceptEdits',
  'full-auto': 'bypassPermissions'
};

/** The app's stored keys vh can use, by provider id. The app has no preset for the last three; a custom provider can use the id. */
export const VOCS_HARNESS_ENV_KEYS: Readonly<Record<string, string>> = {
  ...Object.fromEntries(Object.entries(PROVIDER_ENV_KEYS).filter(([id]) => id !== 'opencode-go')),
  cerebras: 'CEREBRAS_API_KEY', moonshotai: 'MOONSHOT_API_KEY', zai: 'ZAI_API_KEY'
};

/** The process environment plus the app's stored keys. A key already in the environment wins. */
export async function vocsHarnessEnv(getApiKey: (id: string) => Promise<string | undefined>): Promise<NodeJS.ProcessEnv> {
  const env = { ...process.env };
  for (const [provider, envKey] of Object.entries(VOCS_HARNESS_ENV_KEYS)) {
    if (env[envKey]?.trim()) continue;
    const key = await getApiKey(provider);
    if (key) env[envKey] = key;
  }
  return env;
}

export async function vocsHarnessLaunch(ctx: HarnessContext): Promise<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> {
  const binary = ctx.runtime.resolve('vh');
  if (!binary) throw new Error(NOT_FOUND);
  const args = ['acp'];
  const append = sessionAppendPrompt(ctx.session(), await ctx.appInstructions?.());
  if (append) {
    // A file, not an argument: Windows limits the command line, and process lists show it.
    const file = path.join(ctx.sessionDir, 'append-system-prompt.txt');
    await fs.mkdir(ctx.sessionDir, { recursive: true });
    await writeText(file, append);
    args.push('--append-system-prompt', `@${file}`);
  }
  return { command: binary.path, args, env: await vocsHarnessEnv(ctx.getApiKey) };
}

export async function listVocsHarnessModels(
  runtime: RuntimeResolver,
  getApiKey: (id: string) => Promise<string | undefined>
): Promise<{ models: ModelInfo[]; error?: string }> {
  const binary = runtime.resolve('vh');
  if (!binary) return { models: [], error: NOT_FOUND };
  const cwd = runtime.runtimePaths.appRuntimeDir;
  await fs.mkdir(cwd, { recursive: true });
  const result = await runCapture(binary.path, ['models', '--json'], { cwd, env: await vocsHarnessEnv(getApiKey), timeoutMs: 20_000 });
  try {
    if (result.code !== 0) throw new Error('vh models failed');
    const models = parseVocsHarnessModels(result.stdout);
    return models.length ? { models } : { models, error: 'Vocs Harness has no model it can use yet. Add a provider API key in Settings → Providers & keys, or run `ant auth login`.' };
  } catch {
    // Its output is not repeated: a provider error can quote a request.
    return { models: [], error: 'Could not read the model list from Vocs Harness. Check the vh path, then refresh.' };
  }
}

/**
 * The MCP tool a vh `mcp` call names. vh reaches every server through that one tool, so its
 * approval kind alone ("other") says nothing about what would run.
 */
export function vocsHarnessMcpTool(call: { name?: string | null; rawInput?: unknown }): string | undefined {
  if (call.name !== 'mcp' || !call.rawInput || typeof call.rawInput !== 'object' || !('tool' in call.rawInput)) return undefined;
  return typeof call.rawInput.tool === 'string' && call.rawInput.tool ? call.rawInput.tool : undefined;
}

/**
 * True for a read-only tool of a built-in server this session was given. A server vh loaded from its
 * own settings can carry a built-in's name when the app did not send that one, so the name alone is
 * not proof. Only the exact `server/tool` form counts; vh's looser spellings ask instead.
 */
export function isVocsHarnessReadOnlyMcp(tool: string, injected: ReadonlySet<string>): boolean {
  const slash = tool.indexOf('/');
  const server = tool.slice(0, slash);
  return slash > 0 && injected.has(server) && isBuiltinReadOnlyTool(server, tool.slice(slash + 1));
}

/**
 * True when a shell request is about nothing but running commands (and, in the project, editing files).
 * vh gives a reason only for the first problem it finds, and sends no locations, so `npm test && echo x
 * >> .npmrc` looks like `npm test`. What gives it away is the rule it proposes: one rule per problem
 * if rules can cover them all, else the whole command line. Everything not recognised here is false.
 */
export function isPlainVocsHarnessCommand(command: string, reason: string, lastingOption: string | undefined): boolean {
  const rules = /^Allow (.+) in this session$/s.exec(lastingOption ?? '')?.[1];
  if (!rules || rules.endsWith('…')) return false;
  // Rules by prefix. vh never puts a `*` in a rule for one exact command, so none can pose as these.
  if (rules.split(', ').every((rule) => rule === 'Edit(./**)' || /^Bash\([^()*]+:\*\)$/.test(rule))) return true;
  // One exact command, such as `python x.py`. vh calls it "a command" only if nothing else came first.
  const exact = /^Bash\(([^()*,]+)\)$/.exec(rules)?.[1];
  if (!exact || !reason.startsWith('This runs a command.')) return false;
  // A variable can change which program runs (`PATH=. ls`).
  if (/(?:^|\s)\w+\+?=/.test(exact)) return false;
  // A rule for the whole line is also what vh falls back to, so it proves nothing by itself. Then it has
  // to be a single command.
  return exact !== command.trim() || !/[;&|<>`$\r\n]/.test(exact);
}

/** The plan a `switch_mode` request presents for review. */
export function vocsHarnessPlan(rawInput: unknown): string | undefined {
  return rawInput && typeof rawInput === 'object' && 'plan' in rawInput && typeof rawInput.plan === 'string' && rawInput.plan.trim() ? rawInput.plan : undefined;
}
