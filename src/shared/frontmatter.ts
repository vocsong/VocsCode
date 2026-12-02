/**
 * Finds the `---` fenced frontmatter block at the top of a Markdown file. It only splits; turning
 * the block into keys and values stays with each reader, because their YAML subsets differ.
 *
 * The readers disagree on the fences (a BOM, spaces after `---`, a closing fence at end of file, an
 * empty block, `----` or `--- text` as a close). Each keeps its own rules as a named dialect below,
 * so the differences sit in one table instead of in separate regexes. `tests/frontmatter.test.ts`
 * pins every reader on one table of edge cases, and checks the copies that run outside the app
 * bundle (`resources/mcp/vocs-memory.mjs`, `resources/pi/subagent-agents.ts`) against it.
 */

/**
 * How a fence line must read once its line ending is removed: `exact` is `---` alone, `spaced`
 * allows trailing spaces and tabs, `trimmed` allows any surrounding whitespace, and `prefix` accepts
 * any line that starts with `---` (so `----` and `--- end` close too).
 */
export type FenceRule = 'exact' | 'spaced' | 'trimmed' | 'prefix';

export interface FrontmatterRules {
  /** Skip one leading U+FEFF before the opening fence. */
  bom: boolean;
  /** Treat `\r\n` as a line ending. Off for callers that already normalised line endings and see a stray `\r` as text. */
  crlf: boolean;
  /** The opening fence, which must be the first line and end in a newline. */
  open: Exclude<FenceRule, 'prefix'>;
  /** A closing fence followed by a newline. */
  close: FenceRule;
  /** A closing fence on the last line with no newline after it; `null` when that does not close. */
  closeAtEnd: FenceRule | null;
  /** The closing fence may directly follow the opening one. When off, a fence there is a frontmatter line. */
  allowEmpty: boolean;
  /** With no closing fence, everything after the opening line is frontmatter and the body is empty. */
  unclosed: boolean;
}

/** Each reader's rules, as they stood when the readers were unified. */
export const FRONTMATTER_DIALECTS = {
  /** SKILL.md for every harness (`src/main/skills.ts`), also Pi skills and prompts. */
  skill: { bom: true, crlf: true, open: 'spaced', close: 'spaced', closeAtEnd: 'exact', allowEmpty: false, unclosed: false },
  /** Skills embedded in the app bundle (`src/shared/built-in-skills.ts`). */
  builtInSkill: { bom: false, crlf: true, open: 'exact', close: 'exact', closeAtEnd: null, allowEmpty: false, unclosed: false },
  /** Wiki pages, after `\r\n` is normalised (`src/shared/knowledge.ts`, `resources/mcp/vocs-memory.mjs`). */
  knowledge: { bom: false, crlf: false, open: 'exact', close: 'prefix', closeAtEnd: 'prefix', allowEmpty: false, unclosed: false },
  /** Claude Code subagent definitions (`src/shared/claude-agent-files.ts`). */
  claudeAgent: { bom: true, crlf: true, open: 'exact', close: 'prefix', closeAtEnd: 'prefix', allowEmpty: false, unclosed: false },
  /** The shared-skill catalog's strict reader (`src/main/shared-skills.ts`). */
  sharedSkill: { bom: true, crlf: true, open: 'spaced', close: 'spaced', closeAtEnd: null, allowEmpty: true, unclosed: false },
  /**
   * Pi subagent definitions, after `\r\n` is normalised (`src/shared/agent-files.ts`,
   * `resources/pi/subagent-agents.ts`). Both find the fence while parsing values, so a block scalar
   * can swallow an indented `---`; they keep their own walk and are checked against this dialect.
   */
  piAgent: { bom: true, crlf: false, open: 'trimmed', close: 'trimmed', closeAtEnd: 'trimmed', allowEmpty: true, unclosed: true }
} as const satisfies Record<string, FrontmatterRules>;

export interface FrontmatterBlock {
  /** The byte-order mark that was skipped, or ''. */
  bom: string;
  /** The opening fence's line ending, for a rewrite that keeps the file's style. */
  newline: string;
  /** The lines between the fences, without the line ending before the closing fence. */
  frontmatter: string;
  /** Offset just past the closing fence's `---`; the rest of that line runs to `bodyStart`. */
  fenceEnd: number;
  /** Offset of the first line after the closing fence. */
  bodyStart: number;
  /** Everything from `bodyStart`, untrimmed. */
  body: string;
}

interface Line {
  start: number;
  content: string;
  contentEnd: number;
  next: number;
  newline: string;
}

function lineAt(text: string, start: number, crlf: boolean): Line {
  const lf = text.indexOf('\n', start);
  if (lf < 0) return { start, content: text.slice(start), contentEnd: text.length, next: text.length, newline: '' };
  const contentEnd = crlf && lf > start && text[lf - 1] === '\r' ? lf - 1 : lf;
  return { start, content: text.slice(start, contentEnd), contentEnd, next: lf + 1, newline: text.slice(contentEnd, lf + 1) };
}

function isFence(content: string, rule: FenceRule): boolean {
  switch (rule) {
    case 'exact': return content === '---';
    case 'spaced': return /^---[ \t]*$/.test(content);
    case 'trimmed': return content.trim() === '---';
    case 'prefix': return content.startsWith('---');
  }
}

/** Splits off the frontmatter block, or returns null when the text does not open with one under these rules. */
export function splitFrontmatter(text: string, rules: FrontmatterRules): FrontmatterBlock | null {
  const bom = rules.bom && text.startsWith('﻿') ? '﻿' : '';
  const opening = lineAt(text, bom.length, rules.crlf);
  if (!opening.newline || !isFence(opening.content, rules.open)) return null;
  const from = opening.next;
  let previousEnd = from;
  for (let at = from, index = 1; at < text.length; index++) {
    const line = lineAt(text, at, rules.crlf);
    const rule = line.newline ? rules.close : rules.closeAtEnd;
    if ((index > 1 || rules.allowEmpty) && rule && isFence(line.content, rule)) {
      return {
        bom,
        newline: opening.newline,
        frontmatter: index === 1 ? '' : text.slice(from, previousEnd),
        fenceEnd: line.start + line.content.indexOf('---') + 3,
        bodyStart: line.next,
        body: text.slice(line.next)
      };
    }
    previousEnd = line.contentEnd;
    at = line.next;
  }
  if (!rules.unclosed) return null;
  return { bom, newline: opening.newline, frontmatter: text.slice(from), fenceEnd: text.length, bodyStart: text.length, body: '' };
}
