/** The reviewer's read gate on its own; `review-escape.test.ts` tries the same through the real Claude CLI. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CopyGate } from '../src/main/review/gate';

let dir: string;
let root: string;
let gate: CopyGate;
const windows = process.platform === 'win32';

beforeAll(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-review-gate-')));
  root = path.join(dir, 'copies', 'rev_1');
  await fs.mkdir(path.join(root, 'source'), { recursive: true });
  await fs.mkdir(path.join(dir, 'copies', 'rev_10'));
  await fs.writeFile(path.join(root, 'source', 'a.ts'), 'inside');
  await fs.writeFile(path.join(root, 'source', '$id.ts'), 'inside');
  await fs.writeFile(path.join(dir, 'copies', 'rev_10', 'b.ts'), 'outside');
  await fs.writeFile(path.join(dir, 'secret.txt'), 'outside');
  await fs.symlink(dir, path.join(root, 'source', 'out'), windows ? 'junction' : 'dir');
  gate = new CopyGate(root);
});
afterAll(() => fs.rm(dir, { recursive: true, force: true }));

describe('reading in the copy', () => {
  it('gives the tool the real path, however it was named', async () => {
    const real = path.join(root, 'source', 'a.ts');
    for (const name of ['source/a.ts', './source/a.ts', 'source/../source/a.ts', real, ...(windows ? [real.toUpperCase(), 'source\\a.ts'] : [])]) expect(await gate.check('Read', { file_path: name, offset: 2 }), name).toEqual({ allow: true, input: { file_path: real, offset: 2 } });
    expect(await gate.check('Read', { file_path: 'source/$id.ts' })).toMatchObject({ allow: true });
  });
  it('takes a missing folder as the copy itself, and drops input nobody knows', async () => {
    expect(await gate.check('Glob', { pattern: '**/*.{ts,tsx}', cwd: 'C:/' })).toEqual({ allow: true, input: { path: root, pattern: '**/*.{ts,tsx}' } });
    expect(await gate.check('Grep', { pattern: 'a..b|C:\\\\', glob: '*.ts', '-n': true })).toEqual({ allow: true, input: { path: root, pattern: 'a..b|C:\\\\', glob: '*.ts', '-n': true } });
  });
  it('keeps a pattern from being an option of the search program', async () => {
    expect(await gate.check('Grep', { pattern: '--pre=cmd' })).toMatchObject({ allow: true, input: { pattern: '[-]-pre=cmd' } });
    expect(await gate.check('Grep', { pattern: 'x', type: '--pre=cmd' })).toMatchObject({ allow: false });
  });
});

describe('leaving the copy', () => {
  it('is refused for every way to name another file', async () => {
    const secret = path.join(dir, 'secret.txt');
    const names = ['../../secret.txt', secret, '~', '~/secret.txt', '~root/x', `file://${secret}`, 'source/out/secret.txt', 'source/out', '../rev_10/b.ts', 'source/missing.ts', '', ' source/a.ts', '//localhost/c$/x', '\\\\localhost\\c$\\x', '\\\\?\\C:\\Windows\\win.ini', '\\\\.\\C:\\x', '/etc/passwd', '/c/Windows/win.ini', 'source/a.ts\u0000.png',
      ...(windows ? ['source/a.ts::$DATA', 'source/a.ts:hidden', 'C:secret.txt', 'source/a.ts.', 'source/a.ts ', 'NUL:', secret.toUpperCase(), '/cygdrive/c/Windows/win.ini'] : [])];
    for (const name of names) {
      expect(await gate.check('Read', { file_path: name }), name).toMatchObject({ allow: false });
      if (name) for (const tool of ['Grep', 'Glob']) expect(await gate.check(tool, { path: name, pattern: '*' }), `${tool} ${name}`).toMatchObject({ allow: false });
    }
    for (const value of [undefined, 1, null, ['source/a.ts'], { path: 'source/a.ts' }]) expect(await gate.check('Read', { file_path: value })).toMatchObject({ allow: false });
  });
  it.each(['../**', '**/../../*', '/etc/*', 'C:/**', '~/**', '{../x,y}', '{/etc/*,y}', '.{.,x}/*', '{.,x}./*', '..\\*', '*.ts /etc/*', '!/x', 7])('is refused for the pattern %j', async (pattern) => {
    expect(await gate.check('Glob', { pattern })).toMatchObject({ allow: false });
    expect(await gate.check('Grep', { pattern: 'x', glob: pattern })).toMatchObject({ allow: false });
  });
  it.each(['Bash', 'PowerShell', 'Edit', 'Write', 'NotebookEdit', 'Task', 'Agent', 'WebFetch', 'WebSearch', 'ExitPlanMode', 'EnterWorktree', 'Skill', 'ToolSearch', 'mcp__bot__request_merge', 'read', 'constructor', '__proto__', 'Unheard'])('is refused for the tool %s', async (tool) => {
    expect(await gate.check(tool, { file_path: 'source/a.ts', command: 'echo' })).toMatchObject({ allow: false });
  });
});
