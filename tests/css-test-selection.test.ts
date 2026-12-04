import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { expect, it } from 'vitest';

const scripts = path.resolve(import.meta.dirname, '../scripts');
const vitest = path.dirname(createRequire(import.meta.url).resolve('vitest/package.json'));
const css = 'src/renderer/src/styles.css';
const layers = 'tests/store-reset-and-layers.test.ts';
const nested = `tests/nested/${layers}`;
const suffix = `${layers}x`;
const graphSuite = 'tests/affected.test.ts';
const suite = (name: string) => `import { it } from 'vitest'; it(${JSON.stringify(name)}, () => {});`;

function withRepo(check: (fixture: {
  write: (name: string, content: string) => void;
  commit: () => void;
  invoke: (runner: 'test-changed' | 'test-pr', args?: string[], shard?: string) => ReturnType<typeof invoke>;
  reportFiles: () => string[];
  cwd: string;
}) => void) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'vocs-css-'));
  const file = (name: string) => path.join(cwd, name);
  const write = (name: string, content: string) => {
    mkdirSync(path.dirname(file(name)), { recursive: true });
    writeFileSync(file(name), content);
  };
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=.git/no-hooks', ...args,
  ], { cwd, stdio: 'pipe' });
  const commit = () => { git('add', '.'); git('commit', '-m', 'Fixture baseline'); };
  const modules = file('node_modules/vitest');
  try {
    mkdirSync(file('scripts'));
    for (const script of readdirSync(scripts).filter((name) => /^(?:test-.*|vitest-bin|e2e-guard-report)\.mjs$/.test(name))) {
      copyFileSync(path.join(scripts, script), file(`scripts/${script}`));
    }
    mkdirSync(file('node_modules'));
    symlinkSync(vitest, modules, 'junction');
    write('.gitignore', 'node_modules/\nreport*.json\n');
    write('vitest.config.mjs', "export default { test: { include: ['tests/**/*.test.{ts,tsx}'], fileParallelism: false, pool: 'threads', isolate: false } };");
    write(css, '/* valid */\n');
    write('src/input.ts', 'export const selected = true;');
    write(graphSuite, `import { selected } from '../src/input'; if (!selected) throw new Error('bad fixture'); ${suite('graph selected')}`);
    write('tests/smoke.remote-live.test.ts', "import '../src/input'; throw new Error('Live suite must not execute');");
    write(layers, `import { readFileSync } from 'node:fs'; import { it, expect } from 'vitest';
      it('canonical CSS guard', () => expect(readFileSync(${JSON.stringify(css)}, 'utf8')).not.toContain('unlayered'));`);
    for (const lookalike of [nested, suffix]) write(lookalike, "throw new Error('Look-alike must not execute');");
    const allowlist: string[] = JSON.parse(readFileSync(path.join(scripts, 'pr-test-files.json'), 'utf8'));
    write('scripts/pr-test-files.json', JSON.stringify(['tests/allowed.test.ts', ...allowlist.filter((name) => name === layers)]));
    write('tests/allowed.test.ts', suite('allowlisted'));
    git('init', '-b', 'develop');
    commit();
    check({ write, commit, invoke: (runner, args, shard) => invoke(cwd, runner, args, shard), cwd,
      reportFiles: () => JSON.parse(readFileSync(file('report.json'), 'utf8')).testResults.map(({ name }: { name: string }) => path.relative(cwd, name).replaceAll('\\', '/')) });
  } finally {
    if (existsSync(modules)) unlinkSync(modules);
    rmSync(cwd, { recursive: true, force: true });
  }
}

function invoke(cwd: string, runner: string, args: string[] = [], shard = '') {
  const result = spawnSync(process.execPath, [`scripts/${runner}.mjs`, ...args], {
    cwd, encoding: 'utf8', timeout: 40_000,
    env: { ...process.env, VOCS_CODE_TEST_BASE: 'HEAD', VOCS_CODE_TEST_SHARD: shard, VOCS_CODE_TEST_REPORT: path.join(cwd, 'report.json') },
  });
  return { ...result, output: result.stdout + result.stderr };
}

it('includes exactly the canonical CSS suite in the unfiltered plan, list and run for a CSS-only edit', () => {
  withRepo(({ write, invoke }) => {
    write(css, '/* harmless CSS-only edit */');
    const plan = invoke('test-changed', ['--plan']);
    expect(JSON.parse(plan.stdout).suites).toEqual([layers]);
    expect(plan.status, plan.output).toBe(0);
    const listed = invoke('test-changed', ['--list']);
    expect(listed.stdout.trim()).toBe(layers);
    expect(listed.status, listed.output).toBe(0);
    const run = invoke('test-changed');
    expect(run.status, run.output).toBe(0);
    expect(stripVTControlCharacters(run.stdout)).toMatch(/Test Files\s+1 passed \(1\)/);
    expect(run.output).not.toContain('Look-alike must not execute');
  });
});

it('runs the import-graph selection plus the CSS suite without a Windows-sized argv', () => {
  withRepo(({ write, commit, invoke, cwd }) => {
    const affected = Array.from({ length: 185 }, (_, i) => `tests/${'a'.repeat(155)}-${i}.test.ts`);
    for (const test of affected) write(test, `import { selected } from '../src/input'; if (!selected) throw new Error('bad fixture'); ${suite('selected')}`);
    commit();
    write(css, '/* CSS edit */');
    write('src/input.ts', 'export const selected = 2;');
    const expected = [...affected, graphSuite, layers].sort();
    const oldArgvLength = expected.map((name) => path.resolve(cwd, name)).join(' ').length;
    expect(oldArgvLength).toBeGreaterThan(32_767);
    const plan = invoke('test-changed', ['--plan']);
    expect(plan.status, plan.output).toBe(0);
    expect(JSON.parse(plan.stdout).suites).toEqual(expected);
    const list = invoke('test-changed', ['--list']);
    expect(list.status, list.output).toBe(0);
    expect(list.stdout.trim().split(/\r?\n/)).toEqual(expected);
    const run = invoke('test-changed');
    expect(run.status, run.output).toBe(0);
    expect(stripVTControlCharacters(run.stdout)).toMatch(new RegExp(`Test Files\\s+${expected.length} passed \\(${expected.length}\\)`));
  });
});

it('keeps forwarded filename filters scoped to the import graph', () => {
  withRepo(({ write, invoke }) => {
    write(css, '/* unlayered */');
    write('src/input.ts', 'export const selected = 2;');
    const listed = invoke('test-changed', ['--list', graphSuite, '--json']);
    expect(listed.status, listed.output).toBe(0);
    expect((JSON.parse(listed.stdout) as { file: string }[]).map(({ file }) => path.basename(file))).toEqual([path.basename(graphSuite)]);
    const run = invoke('test-changed', [graphSuite]);
    expect(run.status, run.output).toBe(0);
    expect(stripVTControlCharacters(run.stdout)).toMatch(/Test Files\s+1 passed \(1\)/);
  });
});

it.each(['missing', 'excluded'])('fails closed in plan, list and run when the canonical suite is %s', (mode) => {
  withRepo(({ write, invoke, commit, cwd }) => {
    if (mode === 'missing') unlinkSync(path.join(cwd, layers));
    else write('vitest.config.mjs', `export default { test: { exclude: [${JSON.stringify(layers)}] } };`);
    commit();
    write(css, '/* CSS edit */');
    write('src/input.ts', 'export const selected = 2;');
    for (const args of [['--plan'], ['--list'], []]) {
      const result = invoke('test-changed', args);
      expect(result.status, result.output).toBe(1);
      expect(result.stdout).not.toContain(graphSuite);
      expect(result.stderr).toContain(`Required suite ${layers} is missing or excluded by Vitest`);
    }
    const ci = invoke('test-pr', [], '2/3');
    expect(ci.status, ci.output).toBe(1);
    expect(ci.stderr).toContain(`Required suite ${layers} is missing or excluded by Vitest`);
  });
});

it('fails the owning develop PR shard on bad CSS, not the deceptive look-alikes', () => {
  withRepo(({ write, invoke, reportFiles }) => {
    write(css, '/* valid CSS edit */');
    const owner = invoke('test-pr', [], '2/3');
    expect(owner.status, owner.output).toBe(0);
    expect(reportFiles()).toEqual([layers]);
    expect(owner.output).toContain('1 tests passed across 1 requested files; no skips.');
    write(css, '/* unlayered */');
    const bad = invoke('test-pr', [], '2/3');
    expect(bad.status, bad.output).toBe(1);
    expect(reportFiles()).toEqual([layers]);
    expect(bad.output).toContain('canonical CSS guard');
    const other = invoke('test-pr', [], '1/3');
    expect(other.status, other.output).toBe(0);
    expect(reportFiles()).toEqual(['tests/allowed.test.ts']);
  });
});
