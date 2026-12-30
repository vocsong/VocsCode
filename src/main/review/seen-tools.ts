/** Reads a builder's tool events for the app's check of a repair. Each harness has its own names, and one's never count in a session of another. */
import { fileURLToPath } from 'node:url';
import { prepareToolArguments } from '../../../resources/pi/tool-arguments';
import type { ReviewHarness } from '../../shared/review';
import type { TranscriptItem } from '../../shared/types';
import { expandTilde, userHome } from '../harness-homes';

export type ToolItem = Extract<TranscriptItem, { kind: 'tool' }>;

/** `item`: in the terms of Claude Code, which `repair.ts` reads. */
export interface SeenTool {
  item: ToolItem;
  /** Only where the harness itself says it. */
  code?: number;
  /** Part of the output is missing here, so nobody can tell what else it said. */
  cut: boolean;
  /** What it does can't be read, so nobody knows what is in the file afterwards. */
  unreadable?: boolean;
  /** Texts that have to be in the file exactly once, or the app has lost track of it. */
  once?: string[];
}

function claude(item: ToolItem): SeenTool {
  const [, code] = /^\s*(?:Error: )?Exit code:? (\d+)/i.exec(item.output ?? '') ?? [];
  return { item, cut: !!item.outputBlob, ...(code === undefined ? {} : { code: Number(code) }) };
}

/** As Pi reads a path before it opens it. */
function piPath(value: string): string {
  const plain = value.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' ').replace(/^@/, '');
  if (plain.startsWith('file://')) return fileURLToPath(plain);
  const [, drive, rest = ''] = process.platform === 'win32' && !plain.includes('\\') && /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(plain) || [];
  return drive ? `${drive}:/${rest}` : expandTilde(plain, userHome());
}

/** Pi adds these after the output: what it left out, then how the command ended. */
const PI_EXIT = /(?:^|\n)Command exited with code (\d+)\s*$/;
const PI_LEFT_OUT = /\[Showing (?:last|lines) [^\n]*\]\s*$|…\[truncated\]\s*$/;

function pi(item: ToolItem): SeenTool {
  const output = item.output ?? '';
  const seen = { cut: !!item.outputBlob || PI_LEFT_OUT.test(output.replace(PI_EXIT, '')) };
  const input = (item.input ?? {}) as Record<string, unknown>;
  if (item.name === 'bash') {
    const [, code] = item.status === 'error' ? PI_EXIT.exec(output) ?? [] : [];
    return { ...seen, item: { ...item, name: 'Bash' }, ...(code === undefined ? {} : { code: Number(code) }) };
  }
  // A tool of an extension may have a name that means something in Claude Code.
  if (item.name !== 'write' && item.name !== 'edit') return { ...seen, item: { ...item, name: `pi:${item.name}` } };
  try {
    const { path: file, content, edits, oldText } = prepareToolArguments(item.name, input) as Record<string, unknown>;
    if (typeof file !== 'string') throw new Error('No path');
    const file_path = piPath(file);
    if (item.name === 'write') return { ...seen, item: { ...item, name: 'Write', input: { file_path, content } }, unreadable: typeof content !== 'string' };
    const steps = (Array.isArray(edits) ? edits : []) as { oldText?: unknown; newText?: unknown }[];
    const readable = steps.length > 0 && oldText === undefined && steps.every((step) => typeof step?.oldText === 'string' && typeof step.newText === 'string');
    return { ...seen, item: { ...item, name: 'Edit', input: { file_path, edits: steps.map((step) => ({ old_string: step?.oldText, new_string: step?.newText })) } }, unreadable: !readable, once: readable ? steps.map((step) => String(step.oldText)) : [] };
  } catch {
    return { ...seen, item: { ...item, name: `pi:${item.name}` } };
  }
}

export const readTool: Record<ReviewHarness, (item: ToolItem) => SeenTool> = { claude, pi };
/** Claude's shell keeps its folder from one command to the next. Pi begins each one in the project. */
export const KEEPS_FOLDER: Record<ReviewHarness, boolean> = { claude: true, pi: false };
