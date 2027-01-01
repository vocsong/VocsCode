/**
 * What the app finds in a project by reading it (R08: a project without a policy), on real folders and real Git. The
 * fixture is full of traps: every script, hook and Git setting in it that could start a program leaves a mark.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { started } = vi.hoisted(() => ({ started: [] as { command: string; args: string[] }[] }));
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  const seen = <T extends (...args: never[]) => unknown>(run: T): T => ((...args: unknown[]) => { started.push({ command: String(args[0]), args: Array.isArray(args[1]) ? args[1].map(String) : [] }); return run(...args as never[]); }) as unknown as T;
  return { ...real, spawn: seen(real.spawn), exec: seen(real.exec), execFile: seen(real.execFile), fork: seen(real.fork) };
});

import { registerBotHandlers } from '../src/main/handlers/bots';
import { BotService } from '../src/main/bots/service';
import { discoverProject } from '../src/main/verification/discover';
import { ProjectVerifications } from '../src/main/verification/project';

let base: string;
let tmp: string;
let repo: string;
let mark: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const save = (file: string, text: string | object) => {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), typeof text === 'string' ? text : JSON.stringify(text, null, 2));
};
const commit = () => { git('add', '-A'); git('-c', 'core.hooksPath=none', 'commit', '-qm', 'fixture'); };
/** Everything in the project, the Git folder with it, with its content and time. */
const everything = (dir = repo): string[] => readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort().map((name) => {
  const stat = statSync(path.join(dir, name));
  return `${name} ${stat.isFile() ? `${stat.mtimeMs} ${readFileSync(path.join(dir, name), 'base64')}` : ''}`;
});
const trap = () => `node -e "require('fs').writeFileSync('${mark.replace(/\\/g, '/')}', 'ran')"`;

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'vocs-project-')));
  mark = path.join(base, 'it-ran');
  repo = path.join(base, 'template');
  mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'fixture'], ['user.email', 'fixture@example.invalid'], ['core.autocrlf', 'false']] as const) git('config', key, value);
  save('package.json', {
    name: 'shop', workspaces: ['packages/*', '!packages/old'],
    scripts: {
      preinstall: trap(), prepare: trap(), postinstall: trap(), lint: `eslint . && ${trap()}`, 'lint:fix': 'eslint . --fix', typecheck: `tsc --noEmit && ${trap()}`, build: trap(), test: `vitest run && ${trap()}`,
      'test:watch': 'vitest', 'test:live': 'vitest run live', format: 'prettier --write .', quality: 'eslint src', deploy: trap(), dev: 'vite'
    }
  });
  save('package-lock.json', '{}');
  save('AGENTS.md', 'Rules.');
  save('.github/workflows/ci.yml', 'name: Checks\non:\n  pull_request:\njobs:\n  all:\n    steps:\n      - run: npm run lint\n      # - run: npm run build\n      - run: npm test\n');
  save('.husky/pre-commit', trap());
  save('packages/api/package.json', { name: '@shop/api', scripts: { test: 'node --test', build: 'tsc -b' } });
  save('packages/api/tsconfig.json', '{}');
  save('packages/web/package.json', { name: '@shop/web', scripts: { e2e: 'playwright test' } });
  save('packages/web/vitest.config.ts', 'export {};');
  save('packages/old/package.json', { name: '@shop/old', scripts: {} });
  save('services/worker/Cargo.toml', '[package]');
  save('tests/fixtures/app/package.json', { name: 'not-its-own', scripts: { test: 'jest' } });
  save('broken/package.json', '{ nope');
  commit();
});
beforeEach(() => {
  rmSync(mark, { force: true });
  tmp = mkdtempSync(path.join(base, 'case-'));
  repo = path.join(tmp, 'shop');
  cpSync(path.join(base, 'template'), repo, { recursive: true });
});
afterAll(() => { rmSync(base, { recursive: true, force: true, maxRetries: 5 }); });

describe('R08: a project without a policy', () => {
  it('shows each check with its source and how sure that is, in every part of a monorepo', async () => {
    const found = await discoverProject(repo);
    const at = (folder: string) => found.checks.filter((check) => check.folder === folder).map(({ kind, command, certainty }) => [kind, command, certainty]);
    expect(at('')).toEqual([
      ['types', 'npm run typecheck', 'sure'], ['lint', 'npm run lint', 'sure'], ['lint', 'npm run quality', 'likely'], ['build', 'npm run build', 'likely'],
      ['test', 'npm run test', 'sure'], ['test', 'npm run test:live', 'sure']
    ]);
    expect(at('packages/api')).toEqual([['build', 'npm run build', 'sure'], ['test', 'npm run test', 'sure']]);
    expect(at('packages/web'), 'the top already tests, so its config alone is no news').toEqual([['e2e', 'npm run e2e', 'sure']]);
    expect(found.checks.find(({ command }) => command === 'npm run lint')).toMatchObject({ source: { file: 'package.json', detail: expect.stringContaining('scripts.lint: eslint .') }, ci: ['.github/workflows/ci.yml'] });
    expect(found.checks.find(({ command, folder }) => command === 'npm run build' && !folder)?.ci, 'a line that is commented out runs nothing').toEqual([]);
    expect(found.checks.find(({ command }) => command === 'npm run test:live')?.caution).toBeTruthy();
    expect(found.parts.map(({ folder, language, unsupported, unlisted }) => [folder, language, unsupported, unlisted])).toEqual([
      ['', 'JavaScript or TypeScript', undefined, undefined], ['broken', 'JavaScript or TypeScript', undefined, true], ['packages/api', 'JavaScript or TypeScript', undefined, undefined],
      ['packages/old', 'JavaScript or TypeScript', undefined, true], ['packages/web', 'JavaScript or TypeScript', undefined, undefined], ['services/worker', 'Rust', true, undefined]
    ]);
    expect(found.notes).toEqual(['broken/package.json is not valid, so its scripts are unknown.']);
    expect(found.documents.map(({ kind, file }) => [kind, file])).toEqual([['instructions', 'AGENTS.md'], ['lockfile', 'package-lock.json'], ['ci', '.github/workflows/ci.yml'], ['hooks', '.husky']]);
  });

  it('suggests where to begin only while no policy counts, and never hides a broken one behind it', async () => {
    const suggested = async () => {
      const { policy, starter, checks } = await discoverProject(repo);
      return [policy.state, starter?.map((id) => checks.find((check) => check.id === id)?.command) ?? null];
    };
    const starter = ['npm run lint', 'npm run typecheck', 'npm run build', 'npm run test'];
    expect(await suggested()).toEqual(['none', starter]);
    save('.vstack/policy.json', '{}');
    expect(await suggested(), 'nobody agreed to it on the target branch').toEqual(['folder-only', starter]);
    commit();
    expect(await suggested()).toEqual(['broken', null]);
    save('.vstack/policy.json', readFileSync(path.resolve(__dirname, '../.vstack/policy.json'), 'utf8'));
    expect(await suggested(), 'the one in the folder is not the one that counts').toEqual(['broken', null]);
    commit();
    expect(await suggested()).toEqual(['on-target', null]);
  });

  it('reads a plain folder and a part of a repository too', async () => {
    const part = await discoverProject(path.join(repo, 'packages', 'api'));
    expect(part.git?.root).toBe(repo);
    expect(part.checks.map(({ folder, command }) => [folder, command])).toEqual([['', 'npm run build'], ['', 'npm run test']]);
    expect(part.documents.map(({ file }) => file)).toContain('AGENTS.md');
    const plain = path.join(tmp, 'plain');
    mkdirSync(plain);
    writeFileSync(path.join(plain, 'package.json'), JSON.stringify({ packageManager: 'pnpm@9.0.0', scripts: { 'check-types': 'tsc --noEmit' } }));
    expect(await discoverProject(plain)).toMatchObject({ git: null, policy: { state: 'none' }, checks: [{ kind: 'types', command: 'pnpm run check-types', certainty: 'sure' }] });
  });
});

it('runs, changes and sends nothing, whatever the project has set up', async () => {
  // The policy's content is missing, as in a partial clone, and its remote would start a program.
  save('.vstack/policy.json', '{ "version": 2 }');
  commit();
  const blob = git('rev-parse', 'HEAD:.vstack/policy.json');
  rmSync(path.join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
  const script = path.join(tmp, 'trap.sh').replace(/\\/g, '/');
  writeFileSync(script, `#!/bin/sh\necho ran > '${mark.replace(/\\/g, '/')}'\n`, { mode: 0o755 });
  for (const [key, value] of [
    ['remote.origin.url', `ext::sh ${script.replace(/ /g, '% ')}`], ['remote.origin.promisor', 'true'], ['remote.origin.partialclonefilter', 'blob:none'], ['protocol.ext.allow', 'always'],
    ['core.fsmonitor', script], ['core.sshCommand', `sh "${script}"`], ['core.pager', `sh "${script}"`], ['core.hooksPath', '.git/hooks']
  ] as const) git('config', key, value);
  for (const hook of ['post-checkout', 'pre-commit', 'post-index-change', 'reference-transaction', 'fsmonitor-watchman', 'pre-auto-gc']) writeFileSync(path.join(repo, '.git', 'hooks', hook), readFileSync(script), { mode: 0o755 });
  const before = everything();
  started.length = 0;
  const found = await discoverProject(repo);

  expect(found.policy.state, 'it is not fetched, and not taken for "none"').toBe('unreadable');
  expect(found.checks.length).toBeGreaterThan(5);
  expect(started.length).toBeGreaterThan(0);
  const questions = new Set(['rev-parse', 'worktree', 'config', 'for-each-ref', 'symbolic-ref', 'ls-tree', 'cat-file']);
  for (const { command, args } of started) {
    expect(path.basename(command).replace(/\.exe$/i, '')).toBe('git');
    expect(questions).toContain(args[2]);
  }
  expect(existsSync(mark)).toBe(false);
  expect(everything()).toEqual(before);

  // The trap itself works: without the guard, the same question starts the remote's program.
  try { git('cat-file', 'blob', blob); } catch { /* It has no content to give. */ }
  expect(existsSync(mark)).toBe(true);
});

describe('correcting what was found', () => {
  const store = () => new ProjectVerifications(tmp);

  it('takes `develop` for the target, or the default of the remote, and keeps what the user chose instead', async () => {
    expect((await store().read(repo)).git?.target).toMatchObject({ name: 'main', ref: 'main' });
    git('remote', 'add', 'origin', 'https://someone:secret@example.invalid/shop.git');
    git('update-ref', 'refs/remotes/origin/trunk', 'HEAD');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
    const found = await store().read(repo);
    expect(found.git).toMatchObject({ remote: 'origin', target: { name: 'trunk', ref: 'origin/trunk' }, remotes: [{ url: 'https://example.invalid/shop.git' }] });
    expect(JSON.stringify(found)).not.toContain('secret');
    git('branch', 'develop');
    expect((await store().read(repo)).git?.target?.name).toBe('develop');
    expect((await store().correct({ root: repo, target: 'main' })).git).toMatchObject({ target: { name: 'main' }, corrected: { target: 'main' } });
    expect((await store().read(repo)).git?.target?.name, 'also after a restart').toBe('main');
    expect((await store().correct({ root: repo, target: null })).git).toMatchObject({ target: { name: 'develop' }, corrected: {} });
  });

  it('refuses what the project does not have, says when a choice is gone, and never writes over a file it can’t read', async () => {
    for (const target of ['nope', '--output=x', 'HEAD']) await expect(store().correct({ root: repo, target })).rejects.toThrow('no such branch');
    await expect(store().correct({ root: repo, remote: 'nope' })).rejects.toThrow('no such remote');
    git('branch', 'next');
    await store().correct({ root: repo, target: 'next' });
    git('branch', '-D', 'next');
    const gone = await store().read(repo);
    expect(gone.git?.target?.name).toBe('main');
    expect(gone.notes).toContain('The target branch you chose, next, is gone.');
    const file = path.join(tmp, 'project-verification.json');
    writeFileSync(file, '{ "version": 9 }');
    await expect(store().correct({ root: repo, target: 'main' })).rejects.toThrow('can’t be read');
    expect(readFileSync(file, 'utf8')).toBe('{ "version": 9 }');
    expect((await store().read(repo)).checks.length).toBeGreaterThan(0);
  });
});

it('reads only the user’s own projects, and takes nothing else from the window', async () => {
  const service = Object.assign(Object.create(BotService.prototype) as BotService, {
    start: async () => undefined, projects: new ProjectVerifications(tmp), deps: { settings: () => ({ folders: [repo] }), sessions: { list: () => [] } }
  });
  const handlers = new Map<string, (request: unknown) => Promise<unknown>>();
  registerBotHandlers({ deps: { bots: service }, handle: (channel: string, run: (request: unknown) => Promise<unknown>) => { handlers.set(channel, run); } } as unknown as Parameters<typeof registerBotHandlers>[0]);
  const read = handlers.get('bots:project')!;
  const correct = handlers.get('bots:projectCorrect')!;
  for (const request of [undefined, {}, { root: '' }, { root: repo, run: true }]) await expect(read(request)).rejects.toThrow();
  for (const root of [tmp, path.join(repo, 'packages')]) await expect(read({ root })).rejects.toThrow('not one of your projects');
  for (const request of [{ root: repo, target: '' }, { root: repo, target: 1 }, { root: repo, mode: 'managed' }]) await expect(correct(request)).rejects.toThrow();
  await expect(correct({ root: tmp, target: 'main' })).rejects.toThrow('not one of your projects');
  expect(await read({ root: repo })).toMatchObject({ folder: repo, policy: { state: 'none' } });
});
