/**
 * Reads just enough of TOML and INI to see which tables and keys a project's settings have. Values stay raw text: nothing
 * is evaluated, and no other file is followed. Goes through the text once, so a made-up file can't keep it busy.
 */

import { sum } from './results';

/** Keys with their raw values, by table. `a.b.c = 1` in `[x]` is key `c` in `x.a.b`. */
export type Tables = ReadonlyMap<string, ReadonlyMap<string, string>>;

const KEY = /[ \t]*("[^"\n]*"|'[^'\n]*'|[\w-]+)[ \t]*/y;
const BLANK = /(?:\s|#[^\n]*)*/y;
const STRING = /"""(?:[^"\\]|\\[^]|"(?!""))*"{3,5}|'''(?:[^']|'(?!''))*'{3,5}|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'/y;

/** Undefined if it isn't valid TOML, as far as is looked at here. */
export function readToml(text: string): Tables | undefined {
  const tables = new Map<string, Map<string, string>>();
  const table = (name: string) => tables.get(name) ?? tables.set(name, new Map()).get(name);
  let at = text.startsWith('\uFEFF') ? 1 : 0;
  let current: string[] = [];
  const take = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (!match) return undefined;
    at = pattern.lastIndex;
    return match[1] ?? match[0];
  };
  const path = (): string[] | undefined => {
    const parts: string[] = [];
    do {
      const part = take(KEY);
      if (part === undefined) return undefined;
      parts.push(part.replace(/^["']|["']$/g, ''));
    } while (text[at] === '.' && ++at);
    // Longer than any real name, and every key under it would carry it along.
    return sum(parts.map((part) => part.length + 1)) > 1_000 ? undefined : parts;
  };
  for (take(BLANK); at < text.length; take(BLANK)) {
    if (text[at] === '[') {
      const brackets = text[at + 1] === '[' ? 2 : 1;
      at += brackets;
      const name = path();
      if (!name || !text.startsWith(']'.repeat(brackets), at)) return undefined;
      at += brackets;
      current = name;
      table(current.join('.'));
      continue;
    }
    const names = path();
    if (!names || text[at++] !== '=') return undefined;
    let value = '';
    let depth = 0;
    for (; at < text.length && (depth || text[at] !== '\n'); ) {
      const char = text.charAt(at);
      if (char === '"' || char === "'") {
        const string = take(STRING);
        if (string === undefined) return undefined;
        value += string;
        continue;
      }
      if (char === '#') { take(BLANK); if (!depth) break; continue; }
      if (char === '[' || char === '{') depth++;
      if (char === ']' || char === '}') depth--;
      if (depth < 0) return undefined;
      value += char;
      at++;
    }
    if (depth || !value.trim()) return undefined;
    table([...current, ...names.slice(0, -1)].join('.'))?.set(names.at(-1) ?? '', value.trim());
  }
  return tables;
}

/** Whether a table is there, or one inside it. */
export const hasTable = (tables: Tables | undefined, name: string): boolean => [...tables?.keys() ?? []].some((entry) => entry === name || entry.startsWith(`${name}.`));

export const stringsIn = (raw: string | undefined): string[] => [...(raw ?? '').matchAll(/"([^"\n]*)"|'([^'\n]*)'/g)].map((match) => match[1] ?? match[2] ?? '');

/** The names of an INI file's sections, which is all of it that matters here. */
export const iniSections = (text: string | undefined): Set<string> => new Set([...(text ?? '').matchAll(/^\[([^\]\n]+)\]/gm)].map((match) => (match[1] ?? '').trim()));

/** Finds a command in a workflow. A line that installs the tool, or only names a step, doesn't run it. */
export const inWorkflow = (command: string): RegExp => new RegExp(`^(?![ \\t]*(?:-[ \\t]*)?(?:name|uses|key|id):)(?!.*\\binstall\\b).*\\b${command}(?![\\w./=-])`, 'm');
