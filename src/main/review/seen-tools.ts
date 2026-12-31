/** Reads a builder's tool events for the app's check of a repair. Each harness has its own names, and one's never count in a session of another. */
import { prepareToolArguments } from '../../../resources/pi/tool-arguments';
import type { ReviewHarness } from '../../shared/review';
import type { TranscriptItem } from '../../shared/types';
import { piPath } from '../harness/pi-path';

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
  /** What an edit makes of a file, where that isn't Claude Code's way. `whole`: `before` is all of it, not only what the app has seen. */
  apply?: (before: string | undefined, whole: boolean) => string | undefined;
  /** Nobody knows what it changed. */
  blind?: boolean;
}

function claude(item: ToolItem): SeenTool {
  const [, code] = /^\s*(?:Error: )?Exit code:? (\d+)/i.exec(item.output ?? '') ?? [];
  return { item, cut: !!item.outputBlob, ...(code === undefined ? {} : { code: Number(code) }) };
}

/** Pi adds these after the output: what it left out, then how the command ended. */
const PI_EXIT = /(?:^|\n)Command exited with code (\d+)\s*$/;
const PI_LEFT_OUT = /\[Showing (?:last|lines) [^\n]*\]\s*$|…\[truncated\]\s*$/;

const lf = (text: string): string => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
/** Pi takes text that differs only in these for the same, so finding it exactly once has to hold here too. */
const alike = (text: string): string => text.normalize('NFKC').split('\n').map((line) => line.trimEnd()).join('\n')
  .replace(/[\u2018-\u201b]/g, "'").replace(/[\u201c-\u201f]/g, '"').replace(/[\u2010-\u2015\u2212]/g, '-').replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, ' ');

/** Pi looks for every old text in the file as it was, then replaces them all at once. Undefined: the app can't follow it. */
function piEdit(steps: readonly { oldText: string; newText: string }[], before: string | undefined, whole: boolean): string | undefined {
  if (before === undefined) return undefined;
  const text = lf(before);
  const found = steps.map((step) => ({ at: text.indexOf(lf(step.oldText)), length: lf(step.oldText).length, next: lf(step.newText), times: alike(text).split(alike(lf(step.oldText))).length - 1 })).sort((one, other) => one.at - other.at);
  if (found.every(({ at, length, times }) => at >= 0 && length > 0 && times === 1)) {
    if (found.some(({ at }, index) => { const last = found[index - 1]; return last && at < last.at + last.length; })) return undefined;
    return found.toReversed().reduce((left, { at, length, next }) => left.slice(0, at) + next + left.slice(at + length), text);
  }
  // The first thing seen of a file that was there before. After that, an edit the app can't place may have touched what it saw.
  const loading = (text: string) => { const kept = lf(text).split('\n').map((line) => line.trim()).filter(Boolean); return kept.length > 0 && kept.every((line) => LOADS.test(line)); };
  const loads = ({ oldText, newText }: { oldText: string; newText: string }) => loading(oldText) && loading(newText);
  // The test in one step, and beside it only what it loads.
  return !whole && !text && steps.length > 0 && steps.filter((step) => !loads(step)).length <= 1 ? steps.map(({ newText }) => lf(newText)).join('\n') : undefined;
}

const PI_SHELLS: Record<string, string> = { bash: 'Bash', powershell: 'PowerShell' };
/** Pi's and the app's tools that change no file. Any other can be an extension's, or a subagent that writes. */
const PI_CHANGES_NOTHING = new Set(['read', 'grep', 'find', 'ls', 'rg', 'glob', 'ask_user']);

function pi(item: ToolItem): SeenTool {
  const output = item.output ?? '';
  const seen = { cut: !!item.outputBlob || PI_LEFT_OUT.test(output.replace(PI_EXIT, '')) };
  const input = (item.input ?? {}) as Record<string, unknown>;
  const shell = Object.hasOwn(PI_SHELLS, item.name) ? PI_SHELLS[item.name] : undefined;
  if (shell) {
    const [, code] = item.status === 'error' ? PI_EXIT.exec(output) ?? [] : [];
    return { ...seen, item: { ...item, name: shell }, ...(code === undefined ? {} : { code: Number(code) }) };
  }
  // A tool of an extension may have a name that means something in Claude Code.
  const other = { ...seen, item: { ...item, name: `pi:${item.name}` }, blind: !PI_CHANGES_NOTHING.has(item.name) };
  if (item.name !== 'write' && item.name !== 'edit') return other;
  try {
    const { path: file, content, edits, oldText } = prepareToolArguments(item.name, input) as Record<string, unknown>;
    if (typeof file !== 'string') return other;
    const file_path = piPath(file);
    if (item.name === 'write') return { ...seen, item: { ...item, name: 'Write', input: { file_path, content } }, unreadable: typeof content !== 'string' };
    const steps = (Array.isArray(edits) ? edits : []) as { oldText: string; newText: string }[];
    const readable = steps.length > 0 && oldText === undefined && steps.every((step) => typeof step?.oldText === 'string' && typeof step.newText === 'string');
    return { ...seen, item: { ...item, name: 'Edit', input: { file_path } }, unreadable: !readable, apply: (before, whole) => piEdit(steps, before, whole) };
  } catch {
    return other;
  }
}

export const readTool: Record<ReviewHarness, (item: ToolItem) => SeenTool> = { claude, pi };
/** Claude's shell keeps its folder from one command to the next. Pi begins each one in the project. */
export const KEEPS_FOLDER: Record<ReviewHarness, boolean> = { claude: true, pi: false };
/** On Pi, any command after the test was written may have changed it, unless it runs a described test. */
export const COMMANDS_ARE_DOUBT: Record<ReviewHarness, boolean> = { claude: false, pi: true };
/** A line that only loads what a test needs. */
export const LOADS = /^(?:import\b|from\s+\S+\s+import\b|(?:const|let|var)\b.*\brequire\()/;
