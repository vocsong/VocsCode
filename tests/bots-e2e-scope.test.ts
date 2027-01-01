import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { botsE2eFiles, isBotFile, needsBotsE2e } from '../scripts/bots-e2e-scope.mjs';

const root = path.resolve(import.meta.dirname, '..');
const script = path.join(root, 'scripts/bots-e2e-scope.mjs');

describe('bots E2E scope in this repository', () => {
  it.each([
    'src/main/bots/service.ts', 'src/main/bots/new/deep.ts', 'src/main/review/runner.ts', 'src/renderer/src/components/bots/bots.css',
    'src/shared/bots.ts', 'src/shared/bot-limits.ts', 'src/shared/ipc/bots.ts', 'tests/e2e.bots.test.ts', 'tests/bots-jobs.test.ts', 'tests/bot-chat.test.tsx',
    'tests/support/bots-app.ts', 'tests/support/bot-agy.cjs'
  ])('counts %s as a bot file', (file) => {
    expect(isBotFile(file)).toBe(true);
  });

  const needed = botsE2eFiles(root);

  it.each([
    'src/main/session-manager.ts', // bot code names it by type and is handed it at run time
    'src/main/git/exec.ts', 'src/shared/usage-limit.ts', 'src/main/routines/scheduler.ts',
    'src/main/handlers/bots.ts', 'src/main/index.ts', 'src/main/boot/sessions-and-bots.ts', 'src/main/boot/shutdown.ts', 'src/renderer/src/components/Transcript.tsx', 'src/shared/ipc.ts',
    'tests/e2e-ui.ts', 'tests/support/scripted-model.ts', 'tests/fixtures/gh-bare-remote.cjs', 'resources/mcp/vocs-bots.mjs',
    'scripts/e2e-guard.mjs', 'scripts/e2e-guard-report.mjs', 'scripts/e2e-guard-parts.mjs', 'scripts/e2e-guard-times.json', 'scripts/test-shard.mjs', 'package-lock.json', '.github/workflows/ci.yml'
  ])('finds the shared file %s', (file) => {
    expect(needsBotsE2e([file], root)).toBe(true);
  });

  it.each([
    'docs/TESTING.md', 'relay/src/hub.ts', 'src/renderer/src/components/SettingsDialog.tsx', 'src/main/dictation.ts', 'src/shared/ipc/git-fs.ts',
    'tests/e2e.git.test.ts', 'tests/e2e.vision.test.ts', 'tests/robots.test.ts', 'scripts/builder-lifecycle-scope.mjs'
  ])('leaves out %s', (file) => {
    expect(needsBotsE2e([file], root)).toBe(false);
  });

  it('names only files that exist, and every fixture the suite starts by path', () => {
    const tracked = new Set(execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0'));
    expect([...needed].filter((file) => !tracked.has(file))).toEqual([]);
    const sources = [...needed].filter((file) => file === 'tests/e2e.bots.test.ts' || file === 'tests/support/bots-app.ts').map((file) => readFileSync(path.join(root, file), 'utf8')).join('\n');
    const started = [...sources.matchAll(/'tests', '(\w+)', '([\w.-]+)'/g)].map(([, dir, name]) => `tests/${dir}/${name}`);
    expect(started.length).toBeGreaterThanOrEqual(2);
    expect(started.filter((file) => !needed.has(file))).toEqual([]);
  });
});

describe('bots E2E scope of a diff', () => {
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: repo, encoding: 'utf8' });
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  };
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'change'); };
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: 'utf8' });
  const scope = (base = 'develop') => {
    const result = run(base, 'HEAD');
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };

  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), 'vocs-bots-scope-'));
    git('init', '-q', '-b', 'develop');
    write('src/main/bots/service.ts', "import type { Manager } from '../manager';\nimport { run } from '../run';\nexport const service = (m: Manager) => run(m);\n");
    write('src/main/manager.ts', "import { deep } from './deep';\nexport type Manager = typeof deep;\n");
    write('src/main/run.ts', 'export const run = (x: unknown) => x;\n');
    write('src/main/deep.ts', 'export const deep = 1;\n');
    write('src/renderer/src/components/bots/Card.tsx', "import { word } from '@shared/words';\nexport const Card = () => word;\n");
    write('src/shared/words.ts', "export const word = 'a';\n");
    write('src/renderer/src/Badge.tsx', "import { limit } from '@shared/bot-limits';\nexport const Badge = () => limit;\n");
    write('src/shared/bot-limits.ts', 'export const limit = 1;\n');
    write('src/main/wiring.ts', "import {\n  service\n} from './bots/service';\nexport { service };\n");
    write('src/main/typed.ts', "import type { service } from './bots/service';\nexport type S = typeof service;\n");
    write('src/main/other.ts', 'export const other = 1;\n');
    write('tests/e2e.bots.test.ts', "import { ui } from './ui';\nui();\n");
    write('tests/ui.ts', "import { helper } from './helper';\nexport const ui = helper;\n");
    write('tests/helper.ts', 'export const helper = () => undefined;\n');
    write('scripts/e2e-guard.mjs', "import './report.mjs';\n");
    write('scripts/report.mjs', 'export {};\n');
    commit();
    git('checkout', '-qb', 'pr');
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it.each<[string, () => void, boolean]>([
    ['bot code', () => write('src/main/bots/service.ts', 'export const service = 2;\n'), true],
    ['the bots contract', () => write('src/shared/ipc/bots.ts', 'export interface BotsContract {}\n'), true],
    ['a new review file', () => write('src/main/review/run.ts', 'export {};\n'), true],
    ['a bot file deletion', () => git('rm', '-q', 'src/main/bots/service.ts'), true],
    ['a bot file moved away', () => git('mv', 'src/main/bots/service.ts', 'src/main/service.ts'), true],
    ['code the bot code runs', () => write('src/main/run.ts', 'export const run = 1;\n'), true],
    ['code the bot code is handed', () => write('src/main/manager.ts', 'export type Manager = 1;\n'), true],
    ['code that runs bot code', () => write('src/main/wiring.ts', "export { service } from './bots/service';\n// x\n"), true],
    ['code the bot code runs, imported by alias', () => write('src/shared/words.ts', "export const word = 'b';\n"), true],
    ['code that runs bot code, imported by alias', () => write('src/renderer/src/Badge.tsx', "export { limit } from '@shared/bot-limits';\n// x\n"), true],
    ['a test helper of a helper', () => write('tests/helper.ts', 'export const helper = () => 1;\n'), true],
    ['a script the guard imports', () => write('scripts/report.mjs', 'export const a = 1;\n'), true],
    ['one bot file among others', () => { write('src/main/other.ts', '\n'); write('src/shared/bots.ts', '\n'); }, true],
    ['code two imports away', () => write('src/main/deep.ts', 'export const deep = 2;\n'), false],
    ['code that takes only a type from bot code', () => write('src/main/typed.ts', "import type { service } from './bots/service';\nexport type T = typeof service;\n"), false],
    ['unrelated code', () => write('src/main/other.ts', 'export const other = 2;\n'), false],
    ['a document', () => write('docs/bots.md', '# Bots\n'), false]
  ])('%s: %s', (_name, change, expected) => {
    change();
    commit();
    expect(scope()).toBe(`run=${expected}`);
  });

  it('counts only the PR side when develop has moved on', () => {
    write('src/main/other.ts', 'export const other = 2;\n');
    commit();
    git('checkout', '-q', 'develop');
    write('src/main/bots/service.ts', 'export const service = 3;\n');
    commit();
    git('checkout', '-q', 'pr');
    expect(scope()).toBe('run=false');
  });

  it('runs the test when the scope cannot be told', () => {
    expect(scope()).toBe('run=true'); // empty diff
    expect(scope('missing-ref')).toBe('run=true');
    git('mv', 'scripts/e2e-guard.mjs', 'scripts/guard.mjs');
    commit();
    expect(scope()).toBe('run=true'); // the suite's guard is gone, so its imports cannot be read
  });

  it('fails on missing arguments', () => {
    expect(run('develop').status).toBe(2);
  });
});
