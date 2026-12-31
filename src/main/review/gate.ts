/**
 * What a reviewer may do: read and search its review copy. Everything else is refused, tools nobody knows included.
 * It covers what the model asks for; the harness program itself still runs under the user's account.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { requiresPathApproval } from '../harness/permissions';

export type GateAnswer =
  /** To be run with exactly this input: its path is the real one, so the tool can't read it in another way. */
  | { allow: true; input: Record<string, unknown> }
  | { allow: false; reason: string };

export interface ReviewGate {
  /** Real path of the review copy, the only thing that can be read. */
  readonly root: string;
  readonly tools: readonly string[];
  check(tool: string, input: Record<string, unknown>): Promise<GateAnswer>;
}

const refuse = (reason: string): GateAnswer => ({ allow: false, reason });
const OUTSIDE = 'A reviewer can only read files in its review copy.';

/** The harness, the shell or Windows could read these as another place than `path.resolve` does. Decided before the disk is touched, since asking for a network path already signs in there. */
function misleading(target: string): boolean {
  const rest = /^[a-z]:[\\/]/i.test(target) && process.platform === 'win32' ? target.slice(2) : target;
  return target !== target.trim() || /^~|^[\\/]{2}|[\u0000-\u001f]/.test(target) || rest.includes(':') || (process.platform === 'win32' && /[. ](?:[\\/]|$)/.test(target.replace(/(^|[\\/])\.{1,2}(?=[\\/]|$)/g, '$1')));
}

/** Patterns only choose among the files below a folder, so anything that could lead away is refused. */
const leadsAway = (pattern: string): boolean => /\.\.|[:~\\\u0000-\u001f]|(?:^|[{,\s!])\/|\.\{(?:[^}]*,)?\.|[{,]\.(?:,[^}]*)?\}\./.test(pattern);

export class CopyGate implements ReviewGate {
  /** `paths`, `patterns`, `plain`: the input each tool takes. Anything else in it is left out. */
  private static readonly TOOLS: Record<string, { path: string; required?: boolean; patterns?: string[]; plain: string[] }> = {
    Read: { path: 'file_path', required: true, plain: ['offset', 'limit', 'pages'] },
    Glob: { path: 'path', patterns: ['pattern'], plain: [] },
    Grep: { path: 'path', patterns: ['glob'], plain: ['pattern', 'type', 'output_mode', '-A', '-B', '-C', 'context', '-n', '-i', '-o', 'head_limit', 'offset', 'multiline'] }
  };
  readonly tools = Object.keys(CopyGate.TOOLS);

  constructor(readonly root: string) {}

  async check(tool: string, input: Record<string, unknown>): Promise<GateAnswer> {
    const known = Object.hasOwn(CopyGate.TOOLS, tool) ? CopyGate.TOOLS[tool] : undefined;
    if (!known) return refuse('A reviewer can only read and search. This tool is not available.');
    const target = input[known.path];
    if (target === undefined ? known.required : typeof target !== 'string' || !target) return refuse('This needs the path of a file in the review copy.');
    const real = await this.inside(typeof target === 'string' ? target : this.root);
    if (!real) return refuse(OUTSIDE);
    const allowed: Record<string, unknown> = { [known.path]: real };
    for (const key of known.patterns ?? []) {
      const pattern = input[key];
      if (pattern === undefined) continue;
      if (typeof pattern !== 'string' || leadsAway(pattern)) return refuse('A file pattern must stay below its folder: no “..”, drive, home folder, backslash or leading slash.');
      allowed[key] = pattern;
    }
    for (const key of known.plain) {
      const value = input[key];
      if (value === undefined) continue;
      if (!['string', 'number', 'boolean'].includes(typeof value)) return refuse('This input can’t be read.');
      allowed[key] = value;
    }
    // Neither may be taken for an option of the search program.
    if (typeof allowed.type === 'string' && !/^\w[\w-]*$/.test(allowed.type)) return refuse('This is no file type.');
    if (typeof allowed.pattern === 'string' && allowed.pattern.startsWith('-')) allowed.pattern = `[-]${allowed.pattern.slice(1)}`;
    return { allow: true, input: allowed };
  }

  /** The real path of something that exists in the copy. */
  private async inside(target: string): Promise<string | undefined> {
    if (misleading(target) || await requiresPathApproval(this.root, target)) return undefined;
    try {
      const real = await fs.realpath(path.resolve(this.root, target));
      const relative = path.relative(this.root, real);
      return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) ? real : undefined;
    } catch {
      return undefined;
    }
  }
}
