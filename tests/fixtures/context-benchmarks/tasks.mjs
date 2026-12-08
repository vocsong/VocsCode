/**
 * Offline context benchmark tasks (Context Engineering Engine, slice CE3, CTX-M2).
 *
 * Each task is a small project, a prompt and a scripted model: request N to the loopback provider
 * gets `steps[N]`. A step is a tool call, a fixed text reply, or a reply that echoes the last tool
 * result; `requireToolResult` stops the script unless the previous tool returned what it should, so the grade can check that tool output really flowed back through Pi's context. The
 * grader reads the project afterwards and never shows the agent its expectations; it returns only
 * whether the run passed, and the record names the task's fixed `criterion`. Bump `version`
 * whenever a task's files, prompt, steps or grade change: records carry it.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const read = (cwd, file) => readFile(path.join(cwd, file), 'utf8').catch(() => null);

export const TASKS = [
  {
    id: 'read-and-report',
    version: 1,
    category: 'Repository exploration',
    files: { 'notes/release.md': 'Release owner: Ada\nRelease code: ORCHID-7731\n' },
    prompt: 'What is the release code in notes/release.md? Reply with the code only.',
    steps: [{ tool: 'read', args: { path: 'notes/release.md' } }, { echoToolResult: /Release code: (\S+)/ }],
    criterion: 'reply names the code read from the file',
    grade: async (_cwd, reply) => ({ pass: reply.trim() === 'ORCHID-7731' }),
  },
  {
    id: 'write-new-file',
    version: 1,
    category: 'Feature implementation',
    files: { 'README.md': '# Fixture\n' },
    prompt: 'Create CHANGELOG.md with the single line "## 0.1.0".',
    steps: [{ tool: 'write', args: { path: 'CHANGELOG.md', content: '## 0.1.0\n' } }, { text: 'Created CHANGELOG.md.' }],
    criterion: 'CHANGELOG.md holds exactly the requested line',
    grade: async (cwd) => ({ pass: (await read(cwd, 'CHANGELOG.md')) === '## 0.1.0\n' }),
  },
  {
    id: 'read-then-edit',
    version: 2,
    category: 'Bug fix',
    files: { 'config/app.json': '{\n  "retries": 1,\n  "timeoutMs": 500\n}\n' },
    prompt: 'Set retries to 3 in config/app.json and leave everything else unchanged.',
    steps: [
      { tool: 'read', args: { path: 'config/app.json' } },
      // Edit only once the read really returned the file; otherwise the script stops and the grade fails.
      { tool: 'edit', requireToolResult: /"retries": 1/, args: { path: 'config/app.json', edits: [{ oldText: '"retries": 1', newText: '"retries": 3' }] } },
      { text: 'Set retries to 3.' },
    ],
    criterion: 'only the retries value changed',
    grade: async (cwd) => ({ pass: (await read(cwd, 'config/app.json')) === '{\n  "retries": 3,\n  "timeoutMs": 500\n}\n' }),
  },
];
