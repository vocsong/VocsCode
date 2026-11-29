/**
 * Where each harness keeps its home on this machine, resolved the way the harness itself does.
 * One place, so skills, MCP stores, chat import, login checks and pi's agent dir never drift:
 *
 * - `CLAUDE_CONFIG_DIR` (Claude Code), `CODEX_HOME` (Codex), `PI_CODING_AGENT_DIR` (pi) win when
 *   set to something other than whitespace; values are trimmed and a leading `~` expands to home.
 * - Otherwise each falls back to its dot-folder under the user's home.
 *
 * `env` and `home` are injectable so tests never read the real machine. No Electron imports.
 */
import os from 'node:os';
import path from 'node:path';

export interface HarnessHomeOptions {
  env?: NodeJS.ProcessEnv;
  /** The user's home directory; defaults to `userHome(env)`. */
  home?: string;
}

/** The user's home: USERPROFILE (Windows), then HOME, then the OS answer. */
export function userHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.USERPROFILE || env.HOME || os.homedir();
}

/** `~`, `~/x` and `~\x` against `home`; anything else is returned unchanged. */
export function expandTilde(value: string, home: string): string {
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(home, value.slice(2));
  return value;
}

function resolveHome(variable: string, fallback: (home: string) => string, options: HarnessHomeOptions): string {
  const env = options.env ?? process.env;
  const home = options.home ?? userHome(env);
  const override = env[variable]?.trim();
  return override ? expandTilde(override, home) : fallback(home);
}

/** Claude Code's config dir: `CLAUDE_CONFIG_DIR`, else `~/.claude` (skills, credentials, transcripts). */
export function claudeConfigDir(options: HarnessHomeOptions = {}): string {
  return resolveHome('CLAUDE_CONFIG_DIR', (home) => path.join(home, '.claude'), options);
}

/** Claude Code's state file: `.claude.json` inside `CLAUDE_CONFIG_DIR` when set, else `~/.claude.json`. */
export function claudeStateFile(options: HarnessHomeOptions = {}): string {
  return path.join(resolveHome('CLAUDE_CONFIG_DIR', (home) => home, options), '.claude.json');
}

/** Codex's home: `CODEX_HOME`, else `~/.codex` (config.toml, skills, sessions). */
export function codexHome(options: HarnessHomeOptions = {}): string {
  return resolveHome('CODEX_HOME', (home) => path.join(home, '.codex'), options);
}

/** pi's global agent dir: `PI_CODING_AGENT_DIR`, else `~/.pi/agent`. */
export function piAgentDir(options: HarnessHomeOptions = {}): string {
  return resolveHome('PI_CODING_AGENT_DIR', (home) => path.join(home, '.pi', 'agent'), options);
}
