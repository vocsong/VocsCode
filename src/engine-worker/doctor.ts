import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { checkAntigravityAccount } from '../main/harness/antigravity';
import { readClaudeAuthStatus } from '../main/harness/claude-auth-status';
import { allowsSubscriptionObservation } from '../main/harness/claude-subscription';
import { runCapture, type CaptureResult } from '../main/runtime';
import budget from './probe-budget.json';
import type { Doctor, RouteResult } from './protocol';

const MAX_TEXT_BYTES = 256;

// Preserve plain diagnostic/version text, but drop a line with private data before truncation
// so a clipped path, credential or account label can't survive the filter.
function publicText(raw: string | null): string | null {
  const text = raw?.trim();
  if (!text || /[\\/@\p{Cc}\p{Cf}]|account[ _-]?id\b|\bprivate-account\b|\b(?:token|key|secret|password|credential)\s*[:=]|\b(?:sk|ghp|AIza)[_-]/iu.test(text)) return null;
  if (Object.values(process.env).some((value) => value && (value.length >= 4 ? text.includes(value) : text === value))) return null;
  let bytes = 0;
  let chars = 0;
  for (const char of text) {
    bytes += Buffer.byteLength(char);
    if (bytes > MAX_TEXT_BYTES) break;
    chars += char.length;
  }
  return text.slice(0, chars).trimEnd();
}

function inconclusive(result: CaptureResult, check: string): string | undefined {
  if (result.timedOut) return `${check} timed out.`;
  if (result.truncated) return `${check} output exceeded the capture limit.`;
  return undefined;
}

async function claude(binary: string, cwd: string, result: RouteResult, env: NodeJS.ProcessEnv): Promise<RouteResult> {
  const opts = { cwd, env, timeoutMs: budget.claude_command_ms };
  const capture = (args: string[]) => binary.endsWith('.js')
    ? runCapture(process.execPath, [binary, ...args], opts) : runCapture(binary, args, opts);
  const version = await capture(['--version']);
  if (version.code !== 0) {
    const problem = inconclusive(version, 'Claude Code version check');
    if (problem) return { ...result, detail: problem };
    if (version.code === null) return { ...result, status: 'missing', detail: 'Claude Code binary could not be executed.' };
    return { ...result, status: 'incompatible', detail: 'Claude Code version command failed.' };
  }
  // A successful command proves the CLI can run. Even hidden version text doesn't prevent auth status.
  result.version = version.truncated ? null : version.stdout;

  const login = await capture(['auth', 'status', '--json']);
  const { authenticated, authMethod } = readClaudeAuthStatus(login);
  if (authenticated === 'unknown') return { ...result, detail: inconclusive(login, 'Claude Code auth status') ?? 'Claude Code auth status could not be verified.' };
  if (!authenticated) return { ...result, status: 'sign_in_needed', detail: 'Sign in with the official Claude Code CLI, then check again.' };
  const auth = authMethod === 'api-key' ? 'api_key' : authMethod ?? 'other';
  if (auth !== 'subscription') return { ...result, auth, status: 'route_mismatch', detail: 'Claude Code did not report a subscription sign-in.' };
  if (!allowsSubscriptionObservation(env)) {
    const override = Object.entries(env).find(([key, value]) => !allowsSubscriptionObservation({ [key]: value }))?.[0];
    return { ...result, auth, status: 'route_mismatch', detail: `Claude Code launch environment overrides the subscription route: ${override}.` };
  }
  return { ...result, auth, status: 'route_verified' };
}

async function executable(binary: string | null): Promise<boolean> {
  if (binary === null) return false;
  try {
    if (!(await stat(binary)).isFile()) return false;
    await access(binary, constants.X_OK);
    return true;
  } catch { return false; }
}

async function probe({ route, binary }: Doctor['routes'][number], cwd: string, env: NodeJS.ProcessEnv): Promise<RouteResult> {
  const result: RouteResult = { route, status: 'unknown', auth: null, version: null, detail: null };
  const unknown = { ...result, detail: 'The CLI account check did not establish a sign-in.' };
  if (!binary || !await executable(binary)) return { ...result, status: 'missing', detail: 'No executable is configured for this route.' };
  try {
    if (route === 'claude-code') return await claude(binary, cwd, result, env);
    // This checks initialize/listSessions only. It owns the timeout, environment scrub and teardown.
    const signedIn = await checkAntigravityAccount(binary, cwd);
    if (signedIn === true) return { ...result, status: 'route_verified', auth: 'other',
      detail: 'The Antigravity CLI used its saved sign-in with API-key overrides removed.' };
    if (signedIn === false) return { ...result, status: 'sign_in_needed', detail: 'Sign in with the official Antigravity CLI, then check again.' };
  } catch {
    // Do not publish subprocess errors or output.
    return unknown;
  }
  return unknown;
}

export function probeRoutes({ routes, cwd }: Doctor, env: NodeJS.ProcessEnv = { ...process.env }): Promise<RouteResult[]> {
  // Independent deadlines run concurrently, and Promise.all preserves the requested order.
  return Promise.all(routes.map(async (route) => {
    const result = await probe(route, cwd, env);
    return { ...result, version: publicText(result.version), detail: publicText(result.detail) };
  }));
}
