import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

const scripts = path.resolve(import.meta.dirname, '../scripts');

it('uses the branch diff for fallback, but still sees local toolchain edits', () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'vocs-test-changed-'));
  const file = (...parts: string[]) => path.join(cwd, ...parts);
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=.git/no-hooks', ...args,
  ], { cwd, stdio: 'pipe' });
  const invoke = (...args: string[]) => spawnSync(process.execPath, [file('scripts/test-changed.mjs'), ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, VOCS_CODE_TEST_BASE: 'develop' }, timeout: 10_000,
  });
  const selected = (...args: string[]) => {
    const result = invoke(...args);
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!);
  };

  try {
    git('init', '-b', 'develop');
    writeFileSync(file('package-lock.json'), '{}');
    git('add', 'package-lock.json');
    git('commit', '-m', 'Shared base');
    git('branch', 'feature');
    writeFileSync(file('package-lock.json'), '{"upstream":true}');
    git('commit', '-am', 'Upstream-only lockfile change');
    git('switch', 'feature');
    writeFileSync(file('feature.ts'), 'export const feature = true;');
    git('add', 'feature.ts');
    git('commit', '-m', 'Branch source change');

    mkdirSync(file('scripts'));
    for (const script of ['test-changed.mjs', 'test-changed-scope.mjs', 'vitest-bin.mjs']) {
      copyFileSync(path.join(scripts, script), file('scripts', script));
    }
    // Observe the invocation without loading the real repo's hundreds of tests.
    mkdirSync(file('node_modules/vitest'), { recursive: true });
    writeFileSync(file('node_modules/vitest/package.json'), JSON.stringify({ name: 'vitest', bin: { vitest: 'vitest.mjs' } }));
    writeFileSync(file('node_modules/vitest/vitest.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)));');
    writeFileSync(file('.gitignore'), 'node_modules/\n');

    const affected = ['--changed', git('rev-parse', 'develop').toString().trim(), '--passWithNoTests'];
    const excludeLive = ['--exclude', 'tests/smoke.remote-live.test.ts'];
    expect(selected()).toEqual(['run', ...affected, ...excludeLive]);
    expect(selected('--list', '--json')).toEqual(['list', '--filesOnly', ...affected, ...excludeLive, '--json']);

    writeFileSync(file('package-lock.json'), '{"local":true}');
    git('add', 'package-lock.json');
    // Leave the working tree identical to the index so only the cached diff sees the edit.
    expect(git('ls-files', '--modified', '--', 'package-lock.json').toString()).toBe('');
    expect(selected()).toEqual(['run', ...excludeLive]);
    git('restore', '--source=HEAD', '--staged', '--worktree', '--', 'package-lock.json');

    writeFileSync(file('vitest.config.ts'), 'export default {};'); // Untracked config is also global.
    expect(selected('--list')).toEqual(['list', '--filesOnly', ...excludeLive]);
    rmSync(file('vitest.config.ts'));

    git('mv', 'package-lock.json', 'renamed-lock.json');
    git('commit', '-m', 'Remove the lockfile from its expected path');
    expect(selected()).toEqual(['run', ...excludeLive]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it('adds suites that read a changed stylesheet from disk, unless arguments narrow the run', () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'vocs-test-changed-css-'));
  const file = (...parts: string[]) => path.join(cwd, ...parts);
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=.git/no-hooks', ...args,
  ], { cwd, stdio: 'pipe' });
  const invoke = (...args: string[]) => spawnSync(process.execPath, [file('scripts/test-changed.mjs'), ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, VOCS_CODE_TEST_BASE: 'develop' }, timeout: 10_000,
  });
  const selected = (...args: string[]) => {
    const result = invoke(...args);
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    return { argv: JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!), stderr: result.stderr };
  };

  try {
    mkdirSync(file('scripts'));
    for (const script of ['test-changed.mjs', 'test-changed-scope.mjs', 'vitest-bin.mjs']) {
      copyFileSync(path.join(scripts, script), file('scripts', script));
    }
    // Discovery (`list --json=`) finds one import-graph suite; any other call echoes its argv.
    mkdirSync(file('node_modules/vitest'), { recursive: true });
    writeFileSync(file('node_modules/vitest/package.json'), JSON.stringify({ name: 'vitest', bin: { vitest: 'vitest.mjs' } }));
    writeFileSync(file('node_modules/vitest/vitest.mjs'), `
      import { writeFileSync } from 'node:fs';
      import { resolve } from 'node:path';
      const json = process.argv.find((arg) => arg.startsWith('--json='));
      if (json) writeFileSync(json.slice('--json='.length), JSON.stringify([{ file: resolve('tests/graph.test.ts') }]));
      else console.log(JSON.stringify(process.argv.slice(2)));
    `);
    writeFileSync(file('.gitignore'), 'node_modules/\n');
    mkdirSync(file('src/renderer/src'), { recursive: true });
    writeFileSync(file('src/renderer/src/zen.css'), '@layer base {}\n');
    git('init', '-b', 'develop');
    git('add', '.');
    git('commit', '-m', 'Base');
    git('switch', '-c', 'feature');
    writeFileSync(file('src/renderer/src/zen.css'), '@layer base { a { color: red; } }\n');
    git('commit', '-am', 'Stylesheet change');

    const excludeLive = ['--exclude', 'tests/smoke.remote-live.test.ts'];
    const scannedSuite = 'tests/store-reset-and-layers.test.ts';
    // Absolute paths, because Vitest matches file filters by substring (tests/x/tests/graph.test.ts).
    const named = [file('tests/graph.test.ts'), file(scannedSuite)];
    expect(selected().argv).toEqual(['run', ...named, ...excludeLive]);
    expect(selected('--list').argv).toEqual(['list', '--filesOnly', ...named, ...excludeLive]);

    // A filename filter keeps narrowing the plain --changed run instead of widening the selection.
    const filtered = selected('tests/other.test.ts');
    const changed = ['--changed', git('rev-parse', 'develop').toString().trim(), '--passWithNoTests'];
    expect(filtered.argv).toEqual(['run', ...changed, ...excludeLive, 'tests/other.test.ts']);
    expect(filtered.stderr).toContain(`not added: ${scannedSuite}`);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it('resolves vitest from a parent node_modules directory when the worktree has none', () => {
  const outer = mkdtempSync(path.join(tmpdir(), 'vocs-test-changed-parent-'));
  const worktree = path.join(outer, 'worktree');
  const file = (...parts: string[]) => path.join(worktree, ...parts);
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=.git/no-hooks', ...args,
  ], { cwd: worktree, stdio: 'pipe' });

  try {
    mkdirSync(path.join(outer, 'node_modules', 'vitest'), { recursive: true });
    writeFileSync(
      path.join(outer, 'node_modules', 'vitest', 'package.json'),
      JSON.stringify({ name: 'vitest', bin: { vitest: 'custom-bin.mjs' } })
    );
    writeFileSync(
      path.join(outer, 'node_modules', 'vitest', 'custom-bin.mjs'),
      'console.log(JSON.stringify({ resolved: "parent", args: process.argv.slice(2) }));'
    );

    mkdirSync(file('scripts'), { recursive: true });
    for (const script of ['test-changed.mjs', 'test-changed-scope.mjs', 'vitest-bin.mjs']) {
      copyFileSync(path.join(scripts, script), file('scripts', script));
    }
    git('init', '-b', 'develop');
    writeFileSync(file('src.ts'), 'export const a = 1;');
    git('add', 'src.ts');
    git('commit', '-m', 'Base');

    const run = spawnSync(process.execPath, [file('scripts/test-changed.mjs'), '--list'], {
      cwd: worktree,
      encoding: 'utf8',
      env: { ...process.env, VOCS_CODE_TEST_BASE: 'develop' },
      timeout: 10_000,
    });
    expect(run.status, run.error?.message ?? run.stderr).toBe(0);
    const parsed = JSON.parse(run.stdout.trim().split(/\r?\n/).at(-1)!);
    expect(parsed.resolved).toBe('parent');
    expect(parsed.args[0]).toBe('list');
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

const require = createRequire(import.meta.url);
const vitestManifest = require.resolve('vitest/package.json');
const rendererSuite = 'tests/z renderer.test.ts'; // A path containing spaces must survive intact.
const mainSuite = 'tests/a-main.test.ts';
const unrelatedSuite = 'tests/m-unrelated.test.ts';

function withPlanRepo(check: (fixture: {
  base: string;
  write: (name: string, content: string) => void;
  invoke: (args?: string[], baseRef?: string) => ReturnType<typeof invokePlan>;
}) => void, realVitest = true) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'vocs test plan-'));
  const write = (name: string, content: string) => writeFileSync(path.join(cwd, name), content);
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=.git/no-hooks', ...args,
  ], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' },
  }).trim();

  try {
    for (const dir of ['scripts', 'src', 'tests', 'node_modules']) mkdirSync(path.join(cwd, dir));
    for (const script of ['test-changed.mjs', 'test-changed-scope.mjs', 'vitest-bin.mjs']) {
      copyFileSync(path.join(scripts, script), path.join(cwd, 'scripts', script));
    }
    if (realVitest) {
      symlinkSync(path.dirname(vitestManifest), path.join(cwd, 'node_modules/vitest'), 'junction');
    } else {
      mkdirSync(path.join(cwd, 'node_modules/vitest'));
      write('node_modules/vitest/package.json', JSON.stringify({ name: 'vitest', bin: { vitest: 'vitest.mjs' }, version: '0.0.0' }));
    }
    write('.gitignore', 'node_modules/\n');
    write('vitest.config.mjs', `
      // Even JSON-looking config logs are not the discovery result.
      console.log('[{"file":"wrong"}]');
      export default { test: { include: ['tests/*.test.ts'] } };
    `);
    for (const name of ['renderer', 'main', 'shared']) write(`src/${name}.ts`, 'export const value = 1;');
    for (const [suite, source] of [[rendererSuite, 'renderer'], [mainSuite, 'main'], ['tests/smoke.remote-live.test.ts', 'shared']]) {
      write(suite, `
        import { test } from 'vitest';
        import { value as local } from '../src/${source}';
        import { value as shared } from '../src/shared';
        if (local && shared) throw new Error('Plan must not evaluate suite modules');
        test('never run', () => { throw new Error('Plan must not execute tests'); });
      `);
    }
    write(unrelatedSuite, `throw new Error('Plan must not evaluate unrelated suite modules');`);
    git('init', '-b', 'develop');
    git('add', '.');
    git('commit', '-m', 'Plan fixture base');
    check({ base: git('rev-parse', 'HEAD'), write, invoke: (args, baseRef) => invokePlan(cwd, args, baseRef) });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function invokePlan(cwd: string, args = ['--plan'], baseRef = 'develop') {
  return spawnSync(process.execPath, [path.join(cwd, 'scripts/test-changed.mjs'), ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, VOCS_CODE_TEST_BASE: baseRef }, timeout: 10_000,
  });
}

it.each([
  { label: 'renderer-only', edit: 'src/renderer.ts', mode: 'affected', reason: 'changed-files', suites: [rendererSuite], exit: 0 },
  { label: 'shared', edit: 'src/shared.ts', mode: 'affected', reason: 'changed-files', suites: [mainSuite, rendererSuite], exit: 0 },
  { label: 'config fallback', edit: 'vitest.config.mjs', mode: 'full-toolchain', reason: 'vitest.config.mjs', suites: [mainSuite, unrelatedSuite, rendererSuite], exit: 0 },
  { label: 'empty selection', edit: undefined, mode: 'affected', reason: 'changed-files', suites: [], exit: 1 },
])('plans $label using real Vitest discovery without evaluating suites', ({ edit, mode, reason, suites, exit }) => {
  withPlanRepo(({ base, write, invoke }) => {
    if (edit) write(edit, edit.endsWith('.mjs') ? 'export default {};' : 'export const value = 2;');
    const result = invoke();
    expect(result.status, result.error?.message ?? result.stderr).toBe(exit);
    expect(JSON.parse(result.stdout)).toEqual({
      criterion: 'offline.changed-tests', base, mode, reason, suites,
      platform: process.platform, nodeVersion: process.version, vitestVersion: require(vitestManifest).version,
    });
    const repeat = invoke();
    expect(repeat.status).toBe(exit);
    expect(repeat.stdout).toBe(result.stdout);
  });
});

it('rejects plan combinations and an unresolved base without emitting a plan', () => {
  withPlanRepo(({ invoke }) => {
    for (const args of [['--plan', '--list'], ['--list', '--plan'], ['--plan', rendererSuite], ['--plan=false'], ['--plan', '--plan']]) {
      const result = invoke(args);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('--plan must be used by itself');
    }
    const result = invoke(['--plan'], 'no-such-base');
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('no-such-base does not name a commit');
  });
});

it('fails closed rather than treating missing, unreadable or invalid discovery as empty', () => {
  withPlanRepo(({ write, invoke }) => {
    // Emulate broken discovery at the Vitest process boundary only. A JSON-looking stdout
    // message must not turn any of these into a valid plan.
    for (const discovery of [
      '',
      'mkdirSync(list);',
      'writeFileSync(list, "   \\n");',
      'writeFileSync(list, "[]\\nnot JSON");',
      'writeFileSync(list, "{}");',
      'writeFileSync(list, Buffer.from([0xff]));',
      'writeFileSync(list, JSON.stringify([{file:" "}]));',
      'writeFileSync(list, JSON.stringify([{file:resolve("../outside.test.ts")}]));',
      'writeFileSync(list, "[]"); process.exit(3);',
    ]) {
      write('node_modules/vitest/vitest.mjs', `
        import { mkdirSync, writeFileSync } from 'node:fs';
        import { resolve } from 'node:path';
        const list = process.argv.find((arg) => arg.startsWith('--json=')).slice('--json='.length);
        console.log(JSON.stringify([{file:resolve(${JSON.stringify(rendererSuite)})}]));
        ${discovery}
      `);
      const result = invoke();
      expect(result.status, discovery).toBe(1);
      expect(result.stdout, discovery).toBe('');
      expect(result.stderr, discovery).toContain('Cannot plan changed tests:');
    }
  }, false);
});
