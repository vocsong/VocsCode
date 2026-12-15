/**
 * Shared human-readable tool titles and normalized plan-entry parsing across harness adapters.
 * Keeps `item.title` stable per tool (so the Usage panel still groups calls cleanly) while
 * replacing raw snake_case/dotted tool identifiers with clear verb-noun labels.
 */
import type { TranscriptItem } from '../../shared/types';
import { truncate } from '../util/async';

export type PlanEntry = Extract<TranscriptItem, { kind: 'plan' }>['entries'][number];

const MAX_PLAN_STEP_CHARS = 500;

const KNOWN_TITLES: Record<string, string> = {
  read: 'Read file',
  read_file: 'Read file',
  edit: 'Edit file',
  edit_file: 'Edit file',
  multiedit: 'Edit file',
  write: 'Write file',
  write_file: 'Write file',
  notebookedit: 'Edit notebook',
  apply_patch: 'Apply patch',
  glob: 'Find files',
  find: 'Find files',
  grep: 'Search files',
  rg: 'Search files',
  ls: 'List directory',
  list_dir: 'List directory',
  bash: 'Run command',
  powershell: 'Run command',
  shell: 'Run command',
  websearch: 'Web search',
  web_search: 'Web search',
  webfetch: 'Fetch web page',
  web_fetch: 'Fetch web page',
  todowrite: 'Update plan',
  update_plan: 'Update plan',
  todoread: 'Read plan',
  taskcreate: 'Create task',
  taskupdate: 'Update task',
  tasklist: 'List tasks',
  taskget: 'Get task',
  taskoutput: 'Task output',
  taskstop: 'Stop task',
  killshell: 'Stop shell',
  bashoutput: 'Shell output',
  askuserquestion: 'Ask user',
  ask_user: 'Ask user',
  vocs_ask_user: 'Ask user',
  toolsearch: 'Search tools',
  skill: 'Load skill',
  enterplanmode: 'Enter plan mode',
  exitplanmode: 'Exit plan mode',
  listmcpresourcestool: 'List MCP resources',
  readmcpresourcetool: 'Read MCP resource',
  subagent_result: 'Get subagent result',
  subagent_steer: 'Steer subagent'
};

const SUBAGENT_NAMES = new Set([
  'agent',
  'task',
  'subagent',
  'subagent_spawn',
  'subagent_run',
  'spawn_agent'
]);

function humanizeIdentifier(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function capitalize(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

/**
 * Returns a stable, human-readable verb-noun label for `item.title`.
 * Never embeds per-call arguments (like paths or subagent descriptions) so `ToolCard` does not
 * duplicate `item.summary` and the Usage panel still aggregates calls per tool.
 */
export function formatToolTitle(
  name: string,
  _input?: unknown,
  opts?: { mcpServer?: string; mcpTool?: string }
): string {
  if (opts?.mcpServer && opts?.mcpTool) {
    return `${opts.mcpServer}: ${humanizeIdentifier(opts.mcpTool) || opts.mcpTool}`;
  }

  const trimmed = name.trim();
  const lower = trimmed.toLowerCase();

  const known = KNOWN_TITLES[lower];
  if (known) return known;

  if (SUBAGENT_NAMES.has(lower) || lower.startsWith('agent.') || lower.startsWith('subagent_')) {
    if (lower.includes('result')) return 'Get subagent result';
    if (lower.includes('steer')) return 'Steer subagent';
    if (lower.includes('wait')) return 'Wait for subagent';
    if (lower.includes('send') || lower.includes('message')) return 'Message subagent';
    if (lower.includes('close') || lower.includes('stop') || lower.includes('kill')) return 'Close subagent';
    return 'Run subagent';
  }

  if (trimmed.startsWith('mcp__')) {
    const rest = trimmed.slice('mcp__'.length);
    const sep = rest.indexOf('__');
    if (sep > 0 && sep + 2 < rest.length) {
      const server = rest.slice(0, sep);
      const tool = rest.slice(sep + 2);
      return `${server}: ${humanizeIdentifier(tool) || tool}`;
    }
  }

  const dot = trimmed.indexOf('.');
  if (dot > 0 && dot + 1 < trimmed.length) {
    const server = trimmed.slice(0, dot);
    const tool = trimmed.slice(dot + 1);
    return `${server}: ${humanizeIdentifier(tool) || tool}`;
  }

  return capitalize(humanizeIdentifier(trimmed)) || trimmed;
}

export function normalizePlanStatus(raw: unknown): PlanEntry['status'] {
  if (typeof raw !== 'string') return 'pending';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'completed' || normalized === 'done') return 'completed';
  if (normalized === 'in_progress' || normalized === 'inprogress' || normalized === 'in-progress') return 'in_progress';
  return 'pending';
}

export function normalizePlanEntries(raw: unknown): PlanEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: PlanEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const text =
      typeof rec.content === 'string' && rec.content.trim()
        ? rec.content.trim()
        : typeof rec.step === 'string' && rec.step.trim()
          ? rec.step.trim()
          : typeof rec.activeForm === 'string' && rec.activeForm.trim()
            ? rec.activeForm.trim()
            : '';
    if (!text) continue;
    const entry: PlanEntry = {
      content: truncate(text, MAX_PLAN_STEP_CHARS, '…'),
      status: normalizePlanStatus(rec.status)
    };
    if (typeof rec.priority === 'string' && rec.priority.trim()) entry.priority = rec.priority.trim();
    entries.push(entry);
  }
  return entries;
}
