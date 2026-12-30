/** Runs one paid Claude Code session. Everything of the user's own setup that could reach a run is switched off. */
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

/** npm's `claude` on Windows is a script that can't be started without a shell; the program sits beside it. */
export function findClaude(env = process.env, platform = process.platform) {
  if (platform !== 'win32') return 'claude';
  const folders = (env.PATH ?? env.Path ?? '').split(';').filter(Boolean);
  const candidates = folders.flatMap((folder) => [path.join(folder, 'claude.exe'), path.join(folder, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')]);
  return candidates.find((file) => existsSync(file)) ?? 'claude';
}

/** Without what a surrounding Claude Code or Git command set, which would leak into the run. */
export function cleanEnv(env = process.env) {
  const kept = Object.entries(env).filter(([key]) => !/^(CLAUDECODE$|CLAUDE_CODE_|CLAUDE_EFFORT$|GIT_|VOCS_|VSTACK_)/i.test(key) || /^CLAUDE_CODE_(OAUTH_TOKEN|USE_)/i.test(key));
  return { ...Object.fromEntries(kept), DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
}

export function claudeArgs({ role, model, effort, tools, skill, maxUsd }) {
  return [
    '--print', '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
    '--model', model, '--effort', effort, '--max-budget-usd', String(maxUsd),
    // Only the workspace's own settings and skills: not the user's instructions, hooks, plugins or servers.
    '--setting-sources', 'project', '--strict-mcp-config', '--permission-mode', 'acceptEdits',
    // Without the Skill tool Claude Code never shows the model that there is a skill.
    ...(role === 'judge' ? ['--tools', '', '--disable-slash-commands'] : ['--tools', [...new Set([...tools, 'Skill'])].join(','), '--allowedTools', `Skill(${skill})`]),
  ];
}

/** Turns the event lines of one session into an outcome. `ended` says why it stopped early, if it did. */
export function readSession(output, { role, skill, ended = null }) {
  const events = output.split('\n').flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; /* a line cut off by a timeout */ }
  }).filter((event) => event && typeof event === 'object');
  const start = events.find((event) => event.type === 'system' && event.subtype === 'init');
  const result = events.findLast((event) => event.type === 'result');
  const usage = Object.entries(result?.modelUsage ?? {});
  const tokens = usage.reduce((sum, [, used]) => sum + used.inputTokens + used.outputTokens + used.cacheReadInputTokens + used.cacheCreationInputTokens, 0);
  const outcome = {
    answer: typeof result?.result === 'string' ? result.result : '',
    problem: ended ?? (result ? null : 'ended without a result'),
    models: usage.map(([name]) => name.replace(/\[.*\]$/, '')),
    costUsd: result?.total_cost_usd ?? null,
    tokens: result ? tokens : null,
    requests: result?.num_turns ?? null,
    usedSkill: events.some((event) => event.type === 'assistant' && event.message?.content?.some?.((part) => part.type === 'tool_use' && part.name === 'Skill' && part.input?.skill === skill)),
    retries: events.filter((event) => event.type === 'system' && event.subtype === 'api_retry').length,
  };
  if (result && (result.is_error || result.subtype !== 'success')) outcome.problem ??= `ended with ${result.subtype === 'success' ? 'an error' : result.subtype}`;
  if (!start && !result) return { ...outcome, setupError: 'Claude Code did not start a session' };
  if (role === 'agent' && start && !(start.skills?.includes(skill) && start.tools?.includes('Skill'))) return { ...outcome, setupError: `Claude Code did not load the skill ${skill}` };
  // Not signed in, or a usage limit: no version did anything, so it can't count against one.
  if (result?.is_error && tokens === 0) return { ...outcome, setupError: `Claude Code got no answer from the model: ${outcome.answer.slice(0, 300)}` };
  return outcome;
}

function stopTree(child) {
  if (process.platform === 'win32') execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => child.kill());
  else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

/** `command` is the program and its first arguments, so tests can put a scripted program in its place. */
export function claudeRunner({ command = [findClaude()], env = cleanEnv() } = {}) {
  const [program, ...first] = command;
  return {
    madeUp: false,
    version: async () => (await promisify(execFile)(program, [...first, '--version'], { env, windowsHide: true })).stdout.trim(),
    run: (request) => new Promise((resolve) => {
      const child = spawn(program, [...first, ...claudeArgs(request)], { cwd: request.cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
      let output = '';
      let errors = '';
      let ended = null;
      const stop = (why) => { ended ??= why; stopTree(child); };
      const onAbort = () => stop('was interrupted');
      const timer = setTimeout(() => stop(`took longer than ${request.timeoutSeconds} s`), request.timeoutSeconds * 1000);
      request.signal?.addEventListener('abort', onAbort, { once: true });
      if (request.signal?.aborted) onAbort();
      child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
      child.stderr.setEncoding('utf8').on('data', (chunk) => { errors = (errors + chunk).slice(-2_000); });
      child.stdin.on('error', () => {}); // It ended before reading the task; the exit says why.
      child.stdin.end(request.prompt);
      const finish = (startError) => {
        clearTimeout(timer);
        request.signal?.removeEventListener('abort', onAbort);
        if (startError) return resolve({ answer: '', problem: 'could not start', setupError: `Claude Code could not start: ${startError.message}` });
        const outcome = readSession(output, { ...request, ended });
        // A timeout before the first event is still this version's timeout.
        if (ended && outcome.setupError) delete outcome.setupError;
        resolve(outcome.setupError && errors ? { ...outcome, setupError: `${outcome.setupError}. ${errors.trim()}` } : outcome);
      };
      child.once('error', finish);
      child.once('close', () => finish());
    }),
  };
}
