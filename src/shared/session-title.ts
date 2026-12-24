import type { HarnessId, PiRuntime } from './types';

export interface SessionTitleMeta {
  title: string;
  config: {
    harness: string;
    piRuntime?: PiRuntime;
    projectRoot: string;
    acpAgent?: string;
  };
}

const HARNESS_LABELS: Readonly<Record<HarnessId, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  'codex-exec': 'Codex·exec',
  cursor: 'Cursor',
  pi: 'Pi',
  antigravity: 'Antigravity',
  freehand: 'FreeHand',
  'vocs-harness': 'Vocs Harness',
  acp: 'ACP',
  native: 'Native'
};

/** Short display name for a harness id, with a fallback for historical records. */
export function harnessShort(id: string): string {
  return Object.hasOwn(HARNESS_LABELS, id) ? HARNESS_LABELS[id as HarnessId] : id;
}

/** Short display name for a session's harness and runtime (distinguishing opt-in Pi SDK). */
export function sessionHarnessShort(id: string, piRuntime?: PiRuntime): string {
  return id === 'pi' && piRuntime === 'sdk' ? 'Pi SDK' : harnessShort(id);
}

/** Last path segment for both Windows and POSIX separators. */
export function basename(path: string): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** Plain-text equivalent for tooltips, accessible labels and native notifications. */
export function sessionTitleText({ title, config }: SessionTitleMeta): string {
  return sessionHarnessShort(config.harness, config.piRuntime) + ' ' + basename(config.projectRoot) + ' | ' + title;
}
