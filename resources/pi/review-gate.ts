/**
 * What a reviewer on Pi may do: read and search its review copy, nothing else.
 *
 * A pinned copy of `src/main/review/gate.ts` for Pi's own tools: this file runs inside Pi, which can't load the
 * app's sources. `misleading` and `leadsAway` are the same code, and `tests/review-pi-gate.test.ts` keeps them so.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isOutsideCwd } from './subagent-gate';

export type GateAnswer = { allow: true; input: Record<string, unknown> } | { allow: false; reason: string };

/** Names each call the gate let through, so the app can tell when a tool ran without it. */
export const REVIEW_CALL_MARKER = 'VCODE_PI_REVIEW::';

const refuse = (reason: string): GateAnswer => ({ allow: false, reason });
const OUTSIDE = 'A reviewer can only read files in its review copy.';

/** The harness, the shell or Windows could read these as another place than `path.resolve` does. Decided before the disk is touched, since asking for a network path already signs in there. */
function misleading(target: string): boolean {
  const rest = /^[a-z]:[\\/]/i.test(target) && process.platform === 'win32' ? target.slice(2) : target;
  return target !== target.trim() || /^~|^[\\/]{2}|[\u0000-\u001f]/.test(target) || rest.includes(':') || (process.platform === 'win32' && /[. ](?:[\\/]|$)/.test(target.replace(/(^|[\\/])\.{1,2}(?=[\\/]|$)/g, '$1')));
}

/** Patterns only choose among the files below a folder, so anything that could lead away is refused. */
const leadsAway = (pattern: string): boolean => /\.\.|[:~\\\u0000-\u001f]|(?:^|[{,\s!])\/|\.\{(?:[^}]*,)?\.|[{,]\.(?:,[^}]*)?\}\./.test(pattern);

/** Pi turns these into plain spaces before it opens a path, which makes it another path. */
const REWRITTEN = /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/;

export class PiCopyGate {
  private static readonly TOOLS: Record<string, { required?: boolean; pattern?: string; plain: string[] }> = {
    read: { required: true, plain: ['offset', 'limit'] },
    grep: { pattern: 'glob', plain: ['pattern', 'ignoreCase', 'literal', 'context', 'limit'] },
    find: { pattern: 'pattern', plain: ['limit'] },
    ls: { plain: ['limit'] }
  };
  readonly tools: readonly string[] = Object.keys(PiCopyGate.TOOLS);

  /** `root`: real path of the review copy. */
  constructor(readonly root: string) {}

  async check(tool: string, input: Record<string, unknown>): Promise<GateAnswer> {
    const known = Object.hasOwn(PiCopyGate.TOOLS, tool) ? PiCopyGate.TOOLS[tool] : undefined;
    if (!known) return refuse('A reviewer can only read and search. This tool is not available.');
    const target = input.path;
    if (target === undefined ? known.required : typeof target !== 'string' || !target) return refuse('This needs the path of a file in the review copy.');
    const real = await this.inside(typeof target === 'string' ? target : this.root);
    if (!real) return refuse(OUTSIDE);
    const allowed: Record<string, unknown> = { path: real };
    if (known.pattern && input[known.pattern] !== undefined) {
      const pattern = input[known.pattern];
      if (typeof pattern !== 'string' || leadsAway(pattern)) return refuse('A file pattern must stay below its folder: no “..”, drive, home folder, backslash or leading slash.');
      allowed[known.pattern] = pattern;
    }
    for (const key of known.plain) {
      const value = input[key];
      if (value === undefined) continue;
      if (!['string', 'number', 'boolean'].includes(typeof value)) return refuse('This input can’t be read.');
      allowed[key] = value;
    }
    if (known.pattern && await this.runsFromHere(real)) return refuse('This folder holds a program with the name of the search tool, which Windows could start instead. Search a folder below it, or read its files.');
    return { allow: true, input: allowed };
  }

  /** Pi starts `rg` in the folder it searches, by name when it has no copy of its own, and Windows looks there first. */
  private async runsFromHere(folder: string): Promise<boolean> {
    if (process.platform !== 'win32') return false;
    try {
      return (await fs.readdir(folder)).some((name) => /^(?:rg|fd)\.(?:exe|com)$/i.test(name));
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOTDIR'; // A file is searched from the copy's own folder.
    }
  }

  /** The real path of something that exists in the copy. */
  private async inside(target: string): Promise<string | undefined> {
    if (misleading(target) || await isOutsideCwd(this.root, target)) return undefined;
    try {
      const real = await fs.realpath(path.resolve(this.root, target));
      const relative = path.relative(this.root, real);
      return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) && !REWRITTEN.test(real) ? real : undefined;
    } catch {
      return undefined;
    }
  }
}

/** What the app hands a reviewer's process. `undefined`: this is no review. Anything unreadable stops the start. */
export function reviewFromEnv(env: NodeJS.ProcessEnv = process.env): { root: string; prompt: string } | undefined {
  if (env.VOCS_CODE_REVIEW === undefined) return undefined;
  const { root, prompt } = JSON.parse(env.VOCS_CODE_REVIEW) as { root?: unknown; prompt?: unknown };
  if (typeof root !== 'string' || !path.isAbsolute(root) || typeof prompt !== 'string' || !prompt) throw new Error('This review has no copy or no task.');
  return { root, prompt };
}

/** Why this process has more than reading, or nothing. Asked of Pi itself, since an older or newer one may ignore an option. */
export function extraOf(tools: readonly string[], active: readonly string[], offered: readonly { name: string; sourceInfo?: { source?: string } }[], commands: readonly { name: string; source?: string }[]): string | undefined {
  const extra = [
    ...offered.filter(({ name, sourceInfo }) => !tools.includes(name) || sourceInfo?.source !== undefined && sourceInfo.source !== 'builtin').map(({ name }) => name),
    ...active.filter((name) => !tools.includes(name)),
    // Pi 0.85 keeps this one of its own.
    ...commands.filter(({ name, source }) => name !== 'llama' || source !== 'extension').map(({ name }) => `/${name}`)
  ];
  if (extra.length) return `Pi loaded more than a reviewer may have (${extra.slice(0, 5).join(', ')}).`;
  const missing = tools.filter((name) => !active.includes(name));
  return missing.length ? `Pi did not offer ${missing.join(', ')}.` : undefined;
}
