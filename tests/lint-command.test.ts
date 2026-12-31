import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repo = path.resolve(import.meta.dirname, '..');
const nodeModules = path.resolve(createRequire(import.meta.url).resolve('typescript/package.json'), '../..');

function withLintProject(sharedSource: string, check: (cwd: string) => void): void {
  const cwd = mkdtempSync(path.join(tmpdir(), 'vocs-lint-command-'));
  const dependencies = path.join(cwd, 'node_modules');
  let linked = false;
  try {
    for (const dir of ['src/shared', 'src/main', 'relay/src', 'tests', 'scripts', 'resources']) {
      mkdirSync(path.join(cwd, dir), { recursive: true });
    }
    for (const file of ['package.json', '.oxlintrc.json', 'scripts/static-budget.mjs', 'scripts/static-budget.json', 'scripts/check-imports.mjs', 'scripts/unused-code.mjs', 'scripts/unused-code.json']) {
      copyFileSync(path.join(repo, file), path.join(cwd, file));
    }
    writeFileSync(path.join(cwd, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { strict: true, module: 'ESNext', moduleResolution: 'Bundler', types: [] },
      include: ['src'],
    }));
    // The repository's own settings name files this project doesn't have; here nothing counts as unused.
    writeFileSync(path.join(cwd, 'knip.jsonc'), JSON.stringify({ entry: ['src/**/*.ts', 'scripts/*.mjs'], project: ['src/**/*.ts'], include: ['files', 'exports'] }));
    writeFileSync(path.join(cwd, 'src/main/fixture.ts'), 'export const value = 1;\n');
    writeFileSync(path.join(cwd, 'src/shared/fixture.ts'), sharedSource);
    symlinkSync(nodeModules, dependencies, 'junction');
    linked = true;
    check(cwd);
  } finally {
    // Unlink explicitly before recursively removing the fixture; never touch the real dependencies.
    if (linked) unlinkSync(dependencies);
    rmSync(cwd, { recursive: true, force: true });
  }
}

function run(cwd: string, command: string, args: string[], shell = false) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_config_/i.test(name)));
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', env, shell, timeout: 30_000 });
  if (result.error) throw result.error;
  return { ...result, output: result.stdout + result.stderr };
}

// Only this fixed test argv goes through the Windows shell to reach npm.cmd.
function lint(cwd: string, args = ['run', 'lint']) {
  return run(cwd, 'npm', args, process.platform === 'win32');
}

function checkStatic(cwd: string, script: string) {
  return run(cwd, process.execPath, [script]);
}

describe('npm run lint', () => {
  it('fails on a static-budget overrun even when the import graph is clean', () => {
    withLintProject('export const size = (value?: string) => value!.length;\n', (cwd) => {
      const imports = checkStatic(cwd, 'scripts/check-imports.mjs');
      expect(imports.status, imports.output).toBe(0);
      const budget = checkStatic(cwd, 'scripts/static-budget.mjs');
      expect(budget.status, budget.output).toBe(1);
      expect(budget.stderr).toContain('src/shared/fixture.ts  nonNull: 1, ceiling 0');

      const result = lint(cwd);
      expect(result.status, result.output).toBe(1);
      expect(result.stderr).toContain('src/shared/fixture.ts  nonNull: 1, ceiling 0');
    });
  });

  it('fails on an import-layer violation even when the static budget is clean', () => {
    withLintProject("export { value } from '../main/fixture';\n", (cwd) => {
      const budget = checkStatic(cwd, 'scripts/static-budget.mjs');
      expect(budget.status, budget.output).toBe(0);
      const imports = checkStatic(cwd, 'scripts/check-imports.mjs');
      expect(imports.status, imports.output).toBe(1);
      expect(imports.stderr).toContain('src/shared/fixture.ts:1  src/shared imports only src/shared');

      const result = lint(cwd);
      expect(result.status, result.output).toBe(1);
      expect(result.stderr).toContain('src/shared/fixture.ts:1  src/shared imports only src/shared');
    });
  });

  it('forwards --format=json to Oxlint without mixing static output into stdout', () => {
    withLintProject('export const size = (value: string) => value.length;\n', (cwd) => {
      const result = lint(cwd, ['--silent', 'run', 'lint', '--', '--format=json']);
      expect(result.status, result.output).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ diagnostics: [] });
    });
  });
});
