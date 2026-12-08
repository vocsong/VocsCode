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
  'Transcript formatting (Vocs Code renders these natively):',
  '- Reference files as Markdown links `[name](path)` or `[name](path#L10)` (use `[name](file:///abs/path)` for files outside the workspace) so nested or external paths stay concise and open in the file preview.',
  '- End folder paths with `/` (e.g. `src/main/` or `[docs/](docs/)`) so they open in the Files panel.',
  '- Link GitHub PRs, issues, and CI runs with full `https://github.com/...` URLs so PRs open in-app and issues/runs open in the browser.',
  '- Embed local workspace images with `![alt](path.png)` so they render inline.',
  '- Use fenced ```mermaid blocks for architecture or flow diagrams (wrap node labels containing parentheses or brackets in double quotes, e.g. `A["Step (v2)"]`) and GitHub alert callouts (`> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]` on their own first quoted line) for key notices.'
].join('\n');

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
   * The full app-layer prompt passed to every harness session: built-in transcript link guidance
   * followed by any user-authored global and harness-family instructions.
   */
  async sessionPrompt(harness: HarnessId): Promise<string> {
    const user = await this.effective(harness);
    return user ? `${TRANSCRIPT_LINK_PROMPT}\n\n${user}` : TRANSCRIPT_LINK_PROMPT;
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
