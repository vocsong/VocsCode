/**
 * The app's own instruction layer on disk: one markdown file per scope under
 * `<userData>/instructions/`. `global.md` is added to every session; `pi.md`, `claude.md`,
 * `codex.md`, `cursor.md`, `acp.md` and `native.md` add to it for that harness family only.
 *
 * Files rather than a settings key because this is text a user edits and keeps under version
 * control, the same reason the project layer (`AGENTS.md`, `.vocs-code/INSTRUCTIONS.md`) and pi's
 * own prompt files are files. Saving an empty file removes it, so the editor can switch the layer
 * off without leaving an empty artifact behind.
 *
 * Nothing is cached: native rebuilds its system prompt per step, and two small reads there are far
 * cheaper than the staleness a cache would introduce for a user editing the file mid-session.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { APP_INSTRUCTION_MAX_CHARS, APP_INSTRUCTION_SCOPES, appInstructionScope } from '../shared/app-instructions';
import type { AppInstructionFile, AppInstructionScope, HarnessId } from '../shared/types';
import { errorMessage } from './util/async';
import { writeText } from './util/fs';
import type { Logger } from './log';

/**
 * Short built-in guidance teaching every harness how Vocs Code's transcript renders interactive
 * links, paths, inline images, Mermaid diagrams, and GitHub alert callouts. Prepended ahead of
 * user-authored app instructions so user rules always take precedence.
 */
export const TRANSCRIPT_LINK_PROMPT = [
  'Files: `[name](path)`, `[name](path#L10)`, `[name](file:///abs/path)`. End folder paths with `/`. Images: `![alt](path.png)`. PRs/issues/CI: full https://github.com/ URLs.',
  '```mermaid: `A["x (y)"]`. Alerts: `> [!NOTE]` or `> [!WARNING]` then `> text`.',
  'Ready except for human merge, no user hold? Call request_pr_merge once. Not merged. Cursor/Codex exec: instead end after a blank line with:\nMerge handoff: <URL> @ <40-char head SHA> -> <base>\nSummary: <change>\nWhy you: <reason>'
].join('\n');

/**
 * Built-in guidance teaching every harness the visual blocks the transcript draws as cards
 * (`mermaid-diagrams.ts`, `visual-blocks.ts`, `chart-svg.ts` in the renderer), and nudging agents
 * to use them. Plain fenced blocks rather than a tool, so every harness can use them, they survive
 * in history and export, and an engine that ignores the guidance loses nothing.
 */
export const TRANSCRIPT_VISUALS_PROMPT = [
  'Show, don\'t just tell (skip one-liners):',
  '- Images: changed visuals (UI, game, art)? Show them inline every round; adjacent lines = side by side.',
  '- ```mermaid structure/flow/state/plans: flowchart, sequenceDiagram, stateDiagram-v2, classDiagram, erDiagram, gantt.',
  '- ```chart measured/sourced comparisons only. JSON: {"type":"bar","x":["A","B"],"series":[{"name":"ms","data":[12,18]}]}. ≤6 series; null=gap. Optional title, unit, xLabel, yLabel. bar/area (stacked optional), line, scatter ([[x,y],…], omit x), pie/donut (1 series, 6 slices then Other).',
  '- ```html-preview UI: static HTML/CSS/SVG, data: images; no scripts/network. Theme: --fg, --fg-muted, --bg-elev, --border, --accent, --chart-1…6. ```html shows code.'
].join('\n');

/** Every built-in block the app layer adds ahead of user-authored instructions. */
export const BUILTIN_APP_PROMPT = [TRANSCRIPT_LINK_PROMPT, TRANSCRIPT_VISUALS_PROMPT].join('\n\n');

export class AppInstructions {
  private readonly root: string;

  constructor(userData: string, private readonly log: Logger = () => undefined) {
    this.root = path.join(userData, 'instructions');
  }

  /** The directory the editor offers to open, whether or not it exists yet. */
  dir(): string {
    return this.root;
  }

  async read(): Promise<AppInstructionFile[]> {
    return Promise.all(APP_INSTRUCTION_SCOPES.map((scope) => this.readOne(scope)));
  }

  /** Writes one scope; blank content deletes the file. Returns the whole layer, as the editor reads it. */
  async write(scope: AppInstructionScope, content: string): Promise<AppInstructionFile[]> {
    this.requireScope(scope);
    if (content.length > APP_INSTRUCTION_MAX_CHARS) {
      throw new Error(`Instructions are limited to ${APP_INSTRUCTION_MAX_CHARS} characters per file`);
    }
    const file = this.fileFor(scope);
    if (!content.trim()) {
      await fs.rm(file, { force: true });
      this.log('info', `app instructions removed: ${scope}`);
    } else {
      // Atomic: a crash mid-save keeps the previous file instead of a truncated one.
      await writeText(file, content);
      this.log('info', `app instructions saved: ${scope}`);
    }
    return this.read();
  }

  /**
   * The text a session of this harness runs with: the shared file, then the harness family's own.
   * Undefined when neither has anything in it, so callers can leave the harness's prompt untouched.
   */
  async effective(harness: HarnessId): Promise<string | undefined> {
    const parts = await Promise.all((['global', appInstructionScope(harness)] as AppInstructionScope[]).map(async (scope) => (await this.readOne(scope)).content.trim()));
    const text = parts.filter(Boolean).join('\n\n');
    return text || undefined;
  }

  /**
   * The full app-layer prompt passed to every harness session: built-in transcript link and visual
   * guidance followed by any user-authored global and harness-family instructions.
   */
  async sessionPrompt(harness: HarnessId): Promise<string> {
    const user = await this.effective(harness);
    return user ? `${BUILTIN_APP_PROMPT}\n\n${user}` : BUILTIN_APP_PROMPT;
  }

  private fileFor(scope: AppInstructionScope): string {
    return path.join(this.root, `${scope}.md`);
  }

  private requireScope(scope: string): asserts scope is AppInstructionScope {
    if (!APP_INSTRUCTION_SCOPES.includes(scope as AppInstructionScope)) throw new Error(`Unknown instruction scope: ${scope}`);
  }

  private async readOne(scope: AppInstructionScope): Promise<AppInstructionFile> {
    const file = this.fileFor(scope);
    try {
      const text = await fs.readFile(file, 'utf8');
      const truncated = text.length > APP_INSTRUCTION_MAX_CHARS;
      // Use the same UTF-16 character budget as write(), without leaving half a surrogate pair.
      // A truncated read is shown but never saved back: the editor offers the file itself instead.
      const content = truncated ? text.slice(0, APP_INSTRUCTION_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, '') : text;
      return { scope, path: file, exists: true, content, ...(truncated ? { truncated: true } : {}) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.log('warn', `could not read ${file}: ${errorMessage(e)}`);
      return { scope, path: file, exists: false, content: '' };
    }
  }
}
