/**
 * The repo's .npmrc keeps devDependencies in a plain `npm install` / `npm ci` even where
 * NODE_ENV=production is exported, without letting them into the packaged app.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');

/** A config value as npm resolves it in the repo under NODE_ENV=production, ignoring a parent npm run's config. */
function npmConfig(key: string, flags: string[] = []): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_config_/i.test(name)));
  const run = spawnSync('npm', [...flags, 'config', 'get', key], {
    cwd: root, encoding: 'utf8', env: { ...env, NODE_ENV: 'production' }, shell: process.platform === 'win32', timeout: 60_000,
  });
  expect(run.status, run.stderr).toBe(0);
  return run.stdout.trim();
}

describe('npm update script', () => {
  it('installs from the lockfile without rewriting it', () => {
    const { scripts } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts: { update: string } };
    expect(scripts.update.split(/\s*&&\s*/)).toContain('npm ci --include=dev');
  });
});

describe('.npmrc', () => {
  it('omits nothing from a plain install under NODE_ENV=production', () => {
    expect(readFileSync(path.join(root, '.npmrc'), 'utf8')).toMatch(/^include=dev\r?$/m);
    expect(npmConfig('omit')).toBe('');
    expect(npmConfig('include')).toBe('dev');
  });

  it('still leaves devDependencies out of the tree electron-builder packages', () => {
    // app-builder-lib lists production modules with these flags; a command-line include replaces
    // the .npmrc one, so dev stays omitted.
    const flags = ['--include', 'prod', '--include', 'optional', '--omit', 'dev'];
    const collector = readFileSync(createRequire(import.meta.url).resolve('app-builder-lib/out/node-module-collector/npmNodeModulesCollector.js'), 'utf8');
    expect(collector).toContain(flags.map((flag) => JSON.stringify(flag)).join(', '));
    expect(npmConfig('omit', flags)).toBe('dev');
    expect(npmConfig('include', flags)).toBe('prod,optional');
  });
});
