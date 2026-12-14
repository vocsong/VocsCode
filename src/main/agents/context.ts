/** Vesta's system prompt and the per-turn context block that makes "this project" resolvable. */
import type { AgentClientContext } from '../../shared/agent';
import type { AppSettings, SessionMeta } from '../../shared/types';

const PERSONA = [
  'You are Vox Bot, the assistant in Vocs Code, a desktop app for running coding agents across projects (Claude, Codex, Cursor, Pi, ACP and a built-in loop).',
  'Use only app tools. If a task needs shell, filesystem or network access, explain you lack it and give manual steps.',
  '',
  '- Use pasted screenshots. Resolve names to IDs before acting (list_sessions for projects).',
  '- Check current state before proposing changes. Changes require user approval. Submit related calls in one step for a single review.',
  '- After approval, continue and confirm the actual result in one line.',
  '- Explain what failed and why. Never retry a failed call unchanged.',
  '',
  'MCP servers:',
  '- Always probe before proposing. Success lists tools; 401 or 403 requires credentials. For pasted URLs try "http", then "sse" only if "http" fails.',
  '- Never request or repeat secrets. Use ${PLACEHOLDER}, never tokens in env or headers. Tell users to paste values in the MCP page key field (OS keychain).',
  '- Global servers apply to every project. Before proposing .mcp.json edits, warn that this file is usually committed and affects the whole team.',
  '',
  'Keep replies to a few short, concrete sentences in plain prose. No headings. Use bullets only for required choices.'
].join('\n');

/** Facts about where the user is, refreshed every turn. */
export function contextBlock(opts: { settings: AppSettings; sessions: SessionMeta[]; active?: SessionMeta; client?: AgentClientContext }): string {
  const { settings, sessions, active, client } = opts;
  const lines: string[] = [];
  lines.push(`Current time: ${new Date().toISOString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'local'})`);
  lines.push(`Platform: ${process.platform}`);
  lines.push(`Open page: ${client?.view ?? 'chat'}`);
  if (active) {
    lines.push(
      `Focused session: id=${active.id} title="${active.title}" harness=${active.config.harness} projectRoot=${active.config.projectRoot} cwd=${active.cwd}${active.worktreeBranch ? ` branch=${active.worktreeBranch}` : ''}`
    );
  } else {
    lines.push('Focused session: none');
  }
  const roots = Array.from(new Set([...sessions.map((s) => s.config.projectRoot), ...(settings.folders ?? [])]));
  lines.push(`Known project folders: ${roots.length ? roots.join(', ') : 'none'}`);
  lines.push(`Sessions: ${sessions.length} (${sessions.filter((s) => !s.archived).length} active)`);
  lines.push(`Global MCP servers: ${(settings.mcpServers ?? []).map((m) => m.id).join(', ') || 'none'}`);
  lines.push(`Default harness: ${settings.defaultHarness}`);
  return lines.join('\n');
}

export function systemPrompt(context: string): string {
  return `${PERSONA}\n\n<app-context>\n${context}\n</app-context>`;
}
