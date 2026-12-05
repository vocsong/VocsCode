import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const scripts = path.join(root, 'scripts');
const vitest = path.dirname(createRequire(import.meta.url).resolve('vitest/package.json'));
const css = 'src/renderer/src/styles.css';
const layers = 'tests/store-reset-and-layers.test.ts';
const nested = `tests/nested/${layers}`;
const suffix = `${layers}x`;
const graphSuite = 'tests/affected.test.ts';
const live = 'tests/smoke.remote-live.test.ts';
const options = (exclude: string[]) => `{ include: ['tests/**/*.test.{ts,tsx}'],
  exclude: ${JSON.stringify(exclude)}, fileParallelism: false, pool: 'threads', isolate: false }`;
const config = (exclude: string[] = []) => `export default { test: ${options(exclude)} };`;
const inlineProject = (exclude: string[] = []) => `export default { test: {
  projects: [{ test: { ...${options(exclude)}, name: 'offline', expect: { requireAssertions: false } } }]
} };`;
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
    write('vitest.config.mjs', config());
    write(css, '/* valid */\n');
    write('src/input.ts', 'export const selected = true;');
    write(graphSuite, `import { selected } from '../src/input'; if (!selected) throw new Error('bad fixture'); ${suite('graph selected')}`);
    write(live, "import '../src/input'; throw new Error('Live suite must not execute');");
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

function runNode(cwd: string, args: string[], shard = '') {
  const result = spawnSync(process.execPath, args, {
    cwd, encoding: 'utf8', timeout: 40_000,
    env: { ...process.env, VOCS_CODE_TEST_BASE: 'HEAD', VOCS_CODE_TEST_SHARD: shard,
      VOCS_CODE_TEST_REPORT: path.join(cwd, 'report.json'), VOCS_CODE_PR_AFFECTED_CAP: '120' },
  });
  return { ...result, output: result.stdout + result.stderr };
}

function invoke(cwd: string, runner: string, args: string[] = [], shard = '') {
  return runNode(cwd, [`scripts/${runner}.mjs`, ...args], shard);
}

function runCssPolicy(cwd: string) {
  const policy = JSON.parse(readFileSync(path.join(scripts, 'check-policy.json'), 'utf8')) as {
    rules: { checks: { id: string; command: string }[] }[];
  };
  const command = policy.rules.flatMap(({ checks }) => checks).find(({ id }) => id === 'offline.renderer-css-layers')?.command;
  if (!command) throw new Error('Missing offline.renderer-css-layers policy command');
  const words = command.split(' ');
  if (words[0] === 'npm') {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    return runNode(cwd, [path.join(vitest, 'vitest.mjs'), ...pkg.scripts[words[2]].split(' ').slice(1), ...words.slice(4)]);
  }
  return runNode(cwd, words.slice(1));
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
    else write('vitest.config.mjs', config([layers]));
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

it('keeps configured and CLI offline exclusions out of the changed graph', () => {
  withRepo(({ cwd, write, commit, invoke }) => {
    const excluded = 'tests/config-excluded.test.ts';
    // Inert malformed stand-ins: if Vitest transforms either file, discovery itself fails.
    for (const file of [live, excluded]) write(file, 'const = 1;');
    write('vitest.config.mjs', config([excluded]));
    commit();
    write(css, '/* CSS edit */');
    write('src/input.ts', 'export const selected = 2;');
    const cli = runNode(cwd, [path.join(vitest, 'vitest.mjs'), 'list', '--filesOnly', '--changed', 'HEAD', '--exclude', live, '--json']);
    expect(cli.status, cli.output).toBe(0);
    expect((JSON.parse(cli.stdout) as { file: string }[]).map(({ file }) => path.relative(cwd, file).replaceAll('\\', '/'))).toEqual([graphSuite]);
    const plan = invoke('test-changed', ['--plan']);
    expect(plan.status, plan.output).toBe(0);
    expect(JSON.parse(plan.stdout).suites).toEqual([graphSuite, layers]);
    const list = invoke('test-changed', ['--list']);
    expect(list.status, list.output).toBe(0);
    expect(list.stdout.trim().split(/\r?\n/)).toEqual([graphSuite, layers]);
  });
});

it('keeps the remote-live and project-configured exclusions out of the inline project changed graph', () => {
  withRepo(({ write, commit, invoke }) => {
    const excluded = 'tests/config-excluded.test.ts';
    for (const file of [live, excluded]) write(file, 'const = 1;');
    write('vitest.config.mjs', inlineProject([excluded]));
    commit();
    write(css, '/* CSS edit */');
    write('src/input.ts', 'export const selected = 2;');
    const plan = invoke('test-changed', ['--plan']);
    expect(plan.status, plan.output).toBe(0);
    expect(JSON.parse(plan.stdout).suites).toEqual([graphSuite, layers]);
    const list = invoke('test-changed', ['--list']);
    expect(list.status, list.output).toBe(0);
    expect(list.stdout.trim().split(/\r?\n/)).toEqual([`[offline] ${graphSuite}`, `[offline] ${layers}`]);
    const run = invoke('test-changed');
    expect(run.status, run.output).toBe(0);
    expect(stripVTControlCharacters(run.stdout)).toMatch(/Test Files\s+2 passed \(2\)/);
  });
});

it.each([
  ['empty', 'export {};'],
  ['all skipped', "import { it } from 'vitest'; it.skip('skipped CSS guard', () => {});"],
])('fails unfiltered local and standalone CSS runs when the canonical module is %s, even with another passing file', (_, content) => {
  withRepo(({ cwd, write, commit, invoke }) => {
    write(layers, content);
    commit();
    write(css, '/* CSS edit */');
    write('src/input.ts', 'export const selected = 2;');
    const local = invoke('test-changed');
    expect(local.status, local.output).toBe(1);
    expect(local.stderr).toContain(`Required suite ${layers} ran no passing tests`);
    const standalone = runCssPolicy(cwd);
    expect(standalone.status, standalone.output).toBe(1);
    expect(standalone.stderr).toContain(`Required suite ${layers} ran no passing tests`);
  });
});

it.each(['missing', 'excluded'])('fails the standalone CSS policy when the required suite is %s and only a passing suffix decoy matches', (mode) => {
  withRepo(({ cwd, write, commit }) => {
    if (mode === 'missing') unlinkSync(path.join(cwd, layers));
    else write('vitest.config.mjs', config([layers]));
    unlinkSync(path.join(cwd, nested));
    write(suffix, suite('passing suffix decoy'));
    commit();
    const result = runCssPolicy(cwd); // No changed CSS (or any other changed files).
    expect(result.status, result.output).toBe(1);
    expect(result.stderr).toContain(`Required suite ${layers} is missing or excluded by Vitest`);
  });
});

it('runs only the canonical suite for the standalone CSS policy, without any changed files', () => {
  withRepo(({ cwd }) => {
    const result = runCssPolicy(cwd);
    expect(result.status, result.output).toBe(0);
    expect(stripVTControlCharacters(result.stdout)).toMatch(/Test Files\s+1 passed \(1\)/);
  });
});

it('fails the standalone CSS policy on an assertionless canonical test', () => {
  withRepo(({ cwd, write, commit }) => {
    for (const decoy of [nested, suffix]) unlinkSync(path.join(cwd, decoy));
    write(layers, suite('assertionless CSS guard'));
    commit();
    const result = runCssPolicy(cwd);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('expected any number of assertion, but got none');
  });
});

it('requires assertions in the standalone CSS policy in a non-extending inline project', () => {
  withRepo(({ cwd, write }) => {
    write('vitest.config.mjs', inlineProject());
    const asserted = runCssPolicy(cwd);
    expect(asserted.status, asserted.output).toBe(0);
    expect(stripVTControlCharacters(asserted.stdout)).toMatch(/Tests\s+1 passed \(1\)/);
    write(layers, suite('assertionless inline CSS guard'));
    const result = runCssPolicy(cwd);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('expected any number of assertion, but got none');
  });
});

it.each([false, true])('rejects an assertionless expected failure in standalone CSS policy (ordinary pass: %s)', (ordinaryPass) => {
  withRepo(({ cwd, write }) => {
    const passing = "it('asserted CSS guard', ({ expect }) => expect(1).toBe(1));";
    write(layers, `import { it } from 'vitest'; ${passing}`);
    const asserted = runCssPolicy(cwd);
    expect(asserted.status, asserted.output).toBe(0);
    expect(stripVTControlCharacters(asserted.stdout)).toMatch(/Tests\s+1 passed \(1\)/);
    write(layers, `import { it } from 'vitest';
      it.fails('assertionless expected-failure CSS guard', () => {}); ${ordinaryPass ? passing : ''}`);
    const result = runCssPolicy(cwd);
    expect(result.status, result.output).toBe(1);
    expect(result.stderr).toContain(`Required suite ${layers} ran an expected-failure test`);
  });
});

it('does not count a genuinely asserted expected failure as a local CSS pass', () => {
  withRepo(({ write, invoke }) => {
    const expected = "it.fails('asserted expected failure', ({ expect }) => expect(1).toBe(2));";
    write(layers, `import { it } from 'vitest'; ${expected}`);
    write(css, '/* CSS edit */');
    const result = invoke('test-changed');
    expect(result.status, result.output).toBe(1);
    expect(result.stderr).toContain(`Required suite ${layers} ran no passing tests`);
    write(layers, `import { it } from 'vitest'; ${expected} it('ordinary local case', () => {});`);
    const mixed = invoke('test-changed');
    expect(mixed.status, mixed.output).toBe(0);
    expect(stripVTControlCharacters(mixed.stdout)).toMatch(/Tests\s+1 passed.*1 expected fail \(2\)/);
  });
});

it('keeps a case-variant affected extra off the CSS owner’s shard and reports only files each hosted shard selected', () => {
  withRepo(({ cwd, write, commit, invoke, reportFiles }) => {
    const caseVariant = 'tests/Store-reset-and-layers.test.ts';
    // Exercise the real case collision on case-sensitive checkouts; otherwise use an unaffected
    // suffix match to prove the same affected run never widens a positional file filter.
    const extra = existsSync(path.join(cwd, caseVariant)) ? graphSuite : caseVariant;
    if (extra === graphSuite) write(`${graphSuite}x`, "throw new Error('Unaffected suffix match must not execute');");
    else for (const decoy of [nested, suffix]) unlinkSync(path.join(cwd, decoy));
    commit();
    write(extra, suite('affected extra'));
    write(css, '/* CSS edit */');
    const affected = invoke('test-pr', [], '1/3');
    expect(affected.status, affected.output).toBe(0);
    expect(reportFiles()).toEqual(['tests/allowed.test.ts', extra]);
    expect(affected.output).toContain('1 tests passed across 1 requested files; no skips.');
    const owner = invoke('test-pr', [], '2/3');
    expect(owner.status, owner.output).toBe(0);
    expect(reportFiles()).toEqual([layers]);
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
