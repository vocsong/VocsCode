import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { checkAntigravityAccount } from '../main/harness/antigravity';
import { readClaudeAuthStatus } from '../main/harness/claude-auth-status';
import { allowsSubscriptionObservation } from '../main/harness/claude-subscription';
import { runCapture, type CaptureResult } from '../main/runtime';
import type { Doctor, RouteResult } from './protocol';

const CLAUDE_COMMAND_MS = 3_000;

function inconclusive(result: CaptureResult, check: string): string | undefined {
  if (result.timedOut) return `${check} timed out.`;
  if (result.truncated) return `${check} output exceeded the capture limit.`;
  return undefined;
}

async function claude(binary: string, cwd: string, result: RouteResult): Promise<RouteResult> {
  const env = { ...process.env };
  const opts = { cwd, env, timeoutMs: CLAUDE_COMMAND_MS };
  const version = await runCapture(binary, ['--version'], opts);
  const problem = inconclusive(version, 'Claude Code version check');
  if (problem) return { ...result, detail: problem };
  if (version.code === null) return { ...result, status: 'missing', detail: 'Claude Code binary could not be executed.' };
  if (version.code !== 0) return { ...result, status: 'incompatible', detail: 'Claude Code version command failed.' };
  // Extract only the release number, never copy a line of vendor output.
  const number = /^(\d{1,4}\.\d{1,4}\.\d{1,4})(?: \(Claude Code\))?$/.exec(version.stdout.trim())?.[1];
  if (!number) return { ...result, detail: 'Claude Code returned an unrecognised version.' };
  result.version = number;

  const login = await runCapture(binary, ['auth', 'status', '--json'], opts);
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

async function probe({ route, binary }: Doctor['routes'][number], cwd: string): Promise<RouteResult> {
  const result: RouteResult = { route, status: 'unknown', auth: null, version: null, detail: null };
  const unknown = { ...result, detail: 'The CLI account check did not establish a sign-in.' };
  if (!binary || !await executable(binary)) return { ...result, status: 'missing', detail: 'No executable is configured for this route.' };
  try {
    if (route === 'claude-code') return await claude(binary, cwd, result);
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

export function probeRoutes({ routes, cwd }: Doctor): Promise<RouteResult[]> {
  // Independent deadlines run concurrently, and Promise.all preserves the requested order.
  return Promise.all(routes.map((route) => probe(route, cwd)));
}
