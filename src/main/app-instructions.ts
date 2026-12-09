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
 * Short built-in guidance teaching every harness how Vocs Code's transcript turns links and paths
 * into interactive actions (file preview, Files panel, in-app PR panel, inline images). Prepended
 * ahead of user-authored app instructions so user rules always take precedence.
 */
export const TRANSCRIPT_LINK_PROMPT = [
  'Transcript links (Vocs Code renders these as clickable actions):',
  '- Reference files as Markdown links `[name](path)` or `[name](path#L10)` (use `[name](file:///abs/path)` for files outside the workspace) so nested or external paths stay concise and open in the file preview.',
  '- End folder paths with `/` (e.g. `src/main/` or `[docs/](docs/)`) so they open in the Files panel.',
  '- Link GitHub PRs, issues, and CI runs with full `https://github.com/...` URLs so PRs open in-app and issues/runs open in the browser.',
  '- Embed local workspace images with `![alt](path.png)` so they render inline.'
].join('\n');

/**
 * Built-in guidance teaching every harness the visual blocks the transcript draws as cards
 * (`mermaid-diagrams.ts`, `visual-blocks.ts`, `chart-svg.ts` in the renderer), and nudging agents
 * to use them. Plain fenced blocks rather than a tool, so every harness can use them, they survive
 * in history and export, and an engine that ignores the guidance loses nothing.
 */
export const TRANSCRIPT_VISUALS_PROMPT = [
  'Transcript visuals (Vocs Code draws these fenced blocks as interactive cards with Code and Expand buttons). Show, don\'t just tell: when a reply explains structure, flow, sequence, state, architecture, a comparison of numbers or a UI, include the matching visual alongside the prose instead of describing it only in words. One clear visual beats a long paragraph; skip them for one-line answers.',
  '- ```mermaid — diagrams: flowchart, sequenceDiagram, stateDiagram-v2, classDiagram, erDiagram, gantt, timeline, mindmap. Use for call paths, data flow, module dependencies, request lifecycles, state machines and plans.',
  '- ```chart — data charts from JSON: {"type":"bar|line|area|scatter|pie|donut","title":"…","x":["Q1","Q2"],"series":[{"name":"Revenue","data":[12,18]}],"unit":"ms","stacked":false,"xLabel":"…","yLabel":"…"}. Up to 6 series; "stacked" applies to bar and area; null leaves a gap; scatter data is [[x,y],…] with no "x"; pie/donut use one series and show up to 6 slices (the rest fold into Other). Colors come from the theme. Use for benchmarks, sizes, counts, timings, test results and before/after comparisons, only with real numbers you measured or read.',
  '- ```html-preview — static HTML and CSS rendered live in a sandbox (no scripts, no network, no external images; inline SVG and data: images work; https links open in the system browser when clicked). Theme variables are available: var(--fg), var(--fg-muted), var(--bg-elev), var(--border), var(--accent), var(--chart-1)…var(--chart-6). Use for UI mockups, layout comparisons, annotated illustrations and styled summaries. Plain ```html stays a code sample.',
  '- Markdown tables for structured comparisons, and task lists (- [ ] / - [x]) for checklists.'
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
