/** System prompt assembly for the native loop, including any project instruction file it finds. */
import type { ModelRef } from '../../../shared/types';
import { modelName } from '../../../shared/model-names';
import { projectInstructionBlock } from '../project-instructions';
import { detectShell } from './tools';

export async function buildSystemPrompt(cwd: string, opts: { planMode: boolean; append?: string; model: ModelRef }): Promise<string> {
  const shell = detectShell();
  const parts: string[] = [];
  parts.push(`You are Vocs Code’s coding agent. Work autonomously with tools. Model: ${modelName(opts.model.provider, opts.model.model)}.`);
  parts.push(`Working directory: ${cwd}\nOS: ${process.platform} (${process.arch})\nbash shell: ${shell.name}\nDate: ${new Date().toISOString().slice(0, 10)}`);
  parts.push(
    [
      '- Search and read first; never guess APIs or file contents. Keep changes minimal and idiomatic. Ask briefly only if ambiguity makes guessing costly.',
      '- Before any edit or overwrite, use read_file this session for every page of the current version. Follow offsets; failed or stale reads don’t count. Reread after restart or stale errors. Your successful edits refresh coverage.',
      '- Prefer edit_file for small changes, write_file for new files. Never truncate rewrites. Paths default to the working directory.',
      '- Follow search truncation notices; omissions prove nothing. Check bash exit codes and timeouts. Inspect state before retrying timed-out mutations.',
      '- For multi-step tasks, use update_plan to keep a short live checklist of pending, in_progress, and completed steps.',
      '- Verify, fix failures you caused, then summarize changes, checks and remaining work.'
    ].join('\n')
  );
  if (opts.planMode) {
    parts.push('PLAN MODE is active: read-only tools only. Never modify files or state. Give a concrete numbered plan for user approval.');
  }
  const context = await projectInstructionBlock(cwd);
  if (context) parts.push(context);
  if (opts.append) parts.push(opts.append);
  return parts.join('\n\n');
}
